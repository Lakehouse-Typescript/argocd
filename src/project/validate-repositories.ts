/** Checks with the repo server that the repositories of an application can be read and give manifests. */
import type {
  Application,
  ApplicationCondition,
  ApplicationSource,
  AppProject,
  Cluster,
  Repository,
} from '../api/types.ts';
import {
  drySourceOf,
  hasMultipleSources,
  isOciSource,
  MANIFEST_GENERATE_PATHS_ANNOTATION,
  sourcesOf,
} from '../application/index.ts';
import { isArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { withoutEmpty } from '../json/index.ts';
import { annotationOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isHelmOciRepo } from '../repo/helm-repository.ts';
import { explicitSourceType } from '../repo/source.ts';
import type { ManifestRequest, RepoService } from '../repo/types.ts';
import type { Database } from '../settings/database.ts';
import type { SettingsManager } from '../settings/manager.ts';
import { withCredentialsOf } from '../settings/repository-secrets.ts';
import { causeText, StatusError, wrapCause } from '../settings/status-error.ts';
import { getPermittedRepos, getPermittedReposCredentials } from './permissions.ts';
import { effectiveSourceIntegrity } from './source-integrity.ts';
import { getRefSources } from './validate-application.ts';

/** What {@link validateRepositories} works with. */
export interface RepositoryValidationOptions {
  settings: Pick<
    SettingsManager,
    | 'getAppInstanceLabelKey'
    | 'getEnabledSourceTypes'
    | 'getHelmSettings'
    | 'getInstallationId'
    | 'getKustomizeSettings'
    | 'getTrackingMethod'
  >;
  database: Pick<
    Database,
    | 'getAllHelmRepositoryCredentials'
    | 'getAllOciRepositoryCredentials'
    | 'getDestinationCluster'
    | 'getRepository'
    | 'listHelmRepositories'
    | 'listOciRepositories'
  >;
  repoService: Pick<RepoService, 'generateManifest' | 'testRepository'>;
  /** Asks a cluster for its version, such as `v1.37.4`. */
  getServerVersion(cluster: Cluster, signal?: AbortSignal): Promise<string>;
  /** Asks a cluster for everything it serves, as `group/version` and `group/version/Kind`. */
  getApiVersions(cluster: Cluster, signal?: AbortSignal): Promise<string[]>;
  signal?: AbortSignal | undefined;
  logger?: Logger;
}

/** A failure that is a problem of the application rather than of the check. */
class InvalidSpec extends Error {}

/** The condition for a problem of the application. Throws all other errors again. */
function conditionFrom(error: unknown): ApplicationCondition {
  if (!(error instanceof InvalidSpec)) throw error;
  return { type: 'InvalidSpecError', message: error.message };
}

/** Does a part of the check and puts the context before the message of its error. */
async function step<T>(context: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw wrapCause(context, error);
  }
}

/** Like {@link step}, for parts whose failure becomes a condition. */
async function required<T>(context: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new InvalidSpec(`${context}: ${causeText(error)}`);
  }
}

/** An aborted or slow request says nothing about the application, so that it is an error with its own status. */
function rethrowInterrupted(error: unknown, context: string): void {
  if (!isArgoError(error, 'ABORTED', 'TIMEOUT')) return;
  const status = error.code === 'ABORTED' ? 'Canceled' : 'DeadlineExceeded';
  throw new StatusError(status, `${context}: ${causeText(error)}`, { cause: error });
}

/**
 * Checks that all repositories of an application can be reached and that its manifests can be generated. The answer
 * lists the problems, and is empty for a valid application. Throws when the check itself fails: with the code ABORTED or
 * TIMEOUT when the repo server did not answer in time.
 */
export const validateRepositories = (
  application: Application,
  project: AppProject,
  options: RepositoryValidationOptions,
): Promise<ApplicationCondition[]> =>
  findProblems(application, project, options).catch((error: unknown) => [conditionFrom(error)]);

async function findProblems(
  application: Application,
  project: AppProject,
  options: RepositoryValidationOptions,
): Promise<ApplicationCondition[]> {
  const { settings, database, signal } = options;
  const { spec } = application;
  const helmOptions = await step('error getting helm settings', () => settings.getHelmSettings());
  const helmRepos = await step('error listing helm repos', () => database.listHelmRepositories());
  const helmCredentials = await step('error getting helm repo creds', () =>
    database.getAllHelmRepositoryCredentials(),
  );
  const ociRepos = await step('failed to list oci repositories', () => database.listOciRepositories());
  const ociCredentials = await step('failed to get OCI credentials', () =>
    database.getAllOciRepositoryCredentials(),
  );
  const cluster = await required('Unable to get cluster', () =>
    database.getDestinationCluster(spec.destination),
  );
  const kubeVersion = await step('error getting k8s server version', () =>
    options.getServerVersion(cluster, signal),
  );
  const apiVersions = await step('error getting API resources', () =>
    options.getApiVersions(cluster, signal),
  );
  const enabledSourceTypes = await step('error getting enabled source types', () =>
    settings.getEnabledSourceTypes(),
  );
  for (const source of sourcesOf(spec)) await testSource(source, project, options);

  // The branch of the sync source may not exist yet. The hydrator generates the dry source without a cluster.
  const { sourceHydrator } = spec;
  const sources = sourceHydrator ? [drySourceOf(sourceHydrator)] : sourcesOf(spec);
  const refSources = await step('error getting ref sources', () =>
    getRefSources(sources, spec.project ?? '', (url, name) => database.getRepository(url, name)),
  );
  const kustomizeOptions = await required('Error getting Kustomize settings', () =>
    settings.getKustomizeSettings(),
  );
  const sourceIntegrity = effectiveSourceIntegrity(project, options.logger ?? silentLogger);
  const common = {
    appName: application.metadata.name ?? '',
    namespace: spec.destination.namespace ?? '',
    ...(!sourceHydrator && { kubeVersion, apiVersions }),
    helmOptions,
    kustomizeOptions,
    enabledSourceTypes,
    noRevisionCache: true,
    hasMultipleSources: hasMultipleSources(spec),
    refSources: Object.fromEntries(refSources),
    projectName: project.metadata.name ?? '',
    projectSourceRepos: project.spec.sourceRepos ?? [],
    annotationManifestGeneratePaths: annotationOf(application, MANIFEST_GENERATE_PATHS_ANNOTATION) ?? '',
    verifySignature: sourceIntegrity !== undefined,
    ...(sourceIntegrity && { sourceIntegrity }),
  };
  const problems: ApplicationCondition[] = [];
  for (const source of sources) {
    // An OCI artifact may be a chart that has other OCI charts as dependencies.
    const withOci = isOciSource(source);
    const repos = [...helmRepos, ...(withOci ? ociRepos : [])];
    const credentials = [...helmCredentials, ...(withOci ? ociCredentials : [])];
    const request = {
      ...common,
      applicationSource: source,
      revision: source.targetRevision ?? '',
      repos: getPermittedRepos(project, repos),
      helmRepoCreds: getPermittedReposCredentials(project, credentials),
    };
    try {
      await generateManifests(request, options);
    } catch (error) {
      problems.push(conditionFrom(error));
    }
  }
  return problems;
}

/** Checks that the repository of a source can be reached and that the source has options for one type only. */
async function testSource(
  source: ApplicationSource,
  project: AppProject,
  { database, repoService, signal }: RepositoryValidationOptions,
): Promise<void> {
  const { repoURL, chart } = source;
  const repo = await database.getRepository(repoURL, project.metadata.name ?? '');
  const { repo: url, type = '', name = '', project: owner = '' } = repo;
  const label = `&Repository{Repo: ${quote(url)}, Type: ${quote(type)}, Name: ${quote(name)}, Project: ${quote(owner)}}`;
  let problem = '';
  try {
    const typed = {
      ...repo,
      type: chart ? 'helm' : isOciSource(source) || type === 'oci' ? 'oci' : 'git',
      enableOCI: repo.enableOCI || (Boolean(chart) && isHelmOciRepo(repoURL)),
    };
    await step('repo client error while testing repository', () =>
      repoService.testRepository({ repo: typed }, signal ? { signal } : {}),
    );
  } catch (error) {
    rethrowInterrupted(error, `unable to test repository ${label}`);
    problem = `repository not accessible: repositories not accessible: ${label}: ${causeText(error)}`;
  }
  await step('error verifying source type', () => explicitSourceType(source));
  if (problem !== '') throw new InvalidSpec(problem);
}

type RequestWithoutSettings = Omit<ManifestRequest, 'repo'> & { projectName: string };

/** Checks that manifests can be generated from a source. It does not matter whether there are any. */
async function generateManifests(
  request: RequestWithoutSettings,
  { settings, database, repoService, signal }: RepositoryValidationOptions,
): Promise<void> {
  const { applicationSource: source, projectName } = request;
  const repo = await required('Unable to get repository', () =>
    database.getRepository(source.repoURL, projectName),
  );
  const installationID = await required('Error getting installation ID', () => settings.getInstallationId());
  const appLabelKey = await required('Error getting app label key ID', () =>
    settings.getAppInstanceLabelKey(),
  );
  const trackingMethod = await required('Error getting trackingMethod', () => settings.getTrackingMethod());
  const complete: ManifestRequest = {
    ...request,
    repo: knownRepository(source.repoURL, repo),
    installationID,
    appLabelKey,
    trackingMethod,
  };
  const { path = '' } = source;
  try {
    await repoService.generateManifest(complete, signal ? { signal } : {});
  } catch (error) {
    // The files that a pattern stands for may be added later.
    if (isArgoError(error, 'NOT_FOUND') && error.message.includes('matched no files')) return;
    rethrowInterrupted(error, `unable to generate manifests in ${path}`);
    throw new InvalidSpec(`Unable to generate manifests in ${path}: ${causeText(error)}`);
  }
}

/** What the original tells the repo server about a repository here. That is not everything, such as `enableOCI`. */
function knownRepository(url: string, repository: Repository): Repository {
  const { type, name, proxy, noProxy } = repository;
  const { enableLfs, insecureIgnoreHostKey, insecure, inheritedCreds, depth } = repository;
  return {
    ...withCredentialsOf({ repo: url }, repository),
    ...withoutEmpty<Repository>({ type, name, proxy, noProxy }),
    ...withoutEmpty<Repository>({ enableLfs, insecureIgnoreHostKey, insecure, inheritedCreds, depth }),
  };
}
