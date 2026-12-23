/** Loads the manifests an application wants from the repo server. */
import type {
  Application,
  ApplicationSource,
  AppProject,
  RefTarget,
  Repository,
  SourceIntegrity,
} from '../api/types.ts';
import {
  drySourceOf,
  hasMultipleSources,
  instanceName,
  isOciSource,
  isRefSource,
  MANIFEST_GENERATE_PATHS_ANNOTATION,
  sameSource,
} from '../application/index.ts';
import { refreshPathsOf } from '../application/paths.ts';
import { ArgoError, withContext, wrapError } from '../errors.ts';
import { sanitizeRepoUrl } from '../git/url.ts';
import { parseJsonObject } from '../json/index.ts';
import { annotationOf, type KubernetesObject } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { getPermittedRepos, getPermittedReposCredentials } from '../project/permissions.ts';
import { effectiveSourceIntegrity } from '../project/source-integrity.ts';
import { getRefSources, getSyncedRefSources } from '../project/validate-application.ts';
import type { ManifestRequest, ManifestResponse, RepoService } from '../repo/types.ts';
import type { ControllerDatabase, ControllerSettings, LiveState } from './ports.ts';

/** What {@link ManifestLoader} works with. */
export interface ManifestLoaderOptions {
  settings: ControllerSettings;
  database: ControllerDatabase;
  liveState: LiveState;
  repoService: RepoService;
  /** Namespace of Argo CD itself. */
  namespace: string;
  logger?: Logger;
}

/** Which sources to load at which revisions. */
export interface ManifestQuery {
  application: Application;
  project: AppProject;
  sources: readonly ApplicationSource[];
  /** One for each source; where one is missing or empty, that of the source is used. */
  revisions: readonly string[];
  /** Generates the manifests again. */
  noCache?: boolean;
  /** Resolves branches and tags again. */
  noRevisionCache?: boolean;
  /** Tells the tools which versions the cluster has; `true` by default. Without it, the cluster is not asked. */
  sendRuntimeState?: boolean;
  signal?: AbortSignal | undefined;
}

/** Outcome of {@link ManifestLoader.load}. */
export interface LoadedManifests {
  objects: KubernetesObject[];
  /** The answers of the repo server, one for each source. */
  responses: ManifestResponse[];
  /** False when nothing relevant changed since the last comparison. */
  mayHaveChanges: boolean;
}

/** The parts of requests that are the same for all sources. */
type CommonRequest = Pick<
  ManifestRequest,
  | 'appLabelKey'
  | 'appName'
  | 'namespace'
  | 'trackingMethod'
  | 'kubeVersion'
  | 'apiVersions'
  | 'hasMultipleSources'
  | 'installationID'
>;

/** What all sources of a query share. */
interface Context extends ManifestQuery {
  common: CommonRequest;
  sourceIntegrity: SourceIntegrity | undefined;
  refSources: ReadonlyMap<string, RefTarget>;
  syncedRefSources: ReadonlyMap<string, RefTarget>;
}

/** Loads manifests and finds out whether new revisions change anything. */
export class ManifestLoader {
  readonly #options: ManifestLoaderOptions;
  readonly #logger: Logger;

  constructor(options: ManifestLoaderOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Generates the manifests of all sources. */
  async load(query: ManifestQuery): Promise<LoadedManifests> {
    const { database, settings } = this.#options;
    const { project, sources, signal } = query;
    const [helmRepositories, ociRepositories, helmCredentials, ociCredentials] = await Promise.all([
      withContext('failed to list Helm repositories', database.listHelmRepositories()),
      withContext('failed to list OCI repositories', database.listOciRepositories()),
      withContext('failed to get Helm credentials', database.getAllHelmRepositoryCredentials()),
      withContext('failed to get OCI credentials', database.getAllOciRepositoryCredentials()),
    ]);
    const context = await this.#contextOf(query);
    const result: LoadedManifests = { objects: [], responses: [], mayHaveChanges: false };

    for (const [index, source] of sources.entries()) {
      const position = `source ${index + 1} of ${sources.length}`;
      const { revision, hasChanges } = await withContext(
        `failed to evaluate revision changes for ${position}`,
        this.#resolve(context, source, index),
      );
      if (hasChanges) result.mayHaveChanges = true;
      // An OCI artifact may be a chart that has other OCI charts as dependencies.
      const withOci = isOciSource(source);
      const repo = await this.#repositoryOf(source, project);
      this.#logger.debug(
        `Generating Manifest for source ${sanitizeRepoUrl(source.repoURL)} revision ${revision}`,
      );
      let response: ManifestResponse;
      try {
        response = await this.#options.repoService.generateManifest(
          {
            ...context.common,
            repo,
            repos: getPermittedRepos(project, [...helmRepositories, ...(withOci ? ociRepositories : [])]),
            helmRepoCreds: getPermittedReposCredentials(project, [
              ...helmCredentials,
              ...(withOci ? ociCredentials : []),
            ]),
            revision,
            noCache: query.noCache ?? false,
            noRevisionCache: query.noRevisionCache ?? false,
            applicationSource: source,
            kustomizeOptions: settings.getKustomizeSettings(),
            helmOptions: settings.getHelmSettings(),
            enabledSourceTypes: settings.getEnabledSourceTypes(),
            refSources: Object.fromEntries(context.refSources),
            projectName: project.metadata.name ?? '',
            projectSourceRepos: project.spec.sourceRepos ?? [],
            annotationManifestGeneratePaths:
              annotationOf(query.application, MANIFEST_GENERATE_PATHS_ANNOTATION) ?? '',
            verifySignature: context.sourceIntegrity !== undefined,
            ...(context.sourceIntegrity ? { sourceIntegrity: context.sourceIntegrity } : {}),
          },
          signal ? { signal } : {},
        );
      } catch (error) {
        throw generationError(query.application, position, error);
      }
      try {
        result.objects.push(...parseManifests(response.manifests ?? []));
      } catch (error) {
        throw wrapError(`failed to unmarshal manifests for ${position}`, error);
      }
      const label = source.name ? `source ${source.name}` : position;
      result.responses.push(sources.length > 1 ? withSourceName(response, label) : response);
    }
    return result;
  }

  /**
   * Resolves the revisions without generating manifests. Where nothing relevant changed, the cached manifests become
   * valid for the new revision.
   */
  async checkRevisions(query: ManifestQuery): Promise<{ revisions: string[]; haveChanges: boolean }> {
    const context = await this.#contextOf(query);
    const revisions: string[] = [];
    let haveChanges = false;
    for (const [index, source] of query.sources.entries()) {
      const position = `source ${index + 1} of ${query.sources.length}`;
      const { revision, hasChanges } = await withContext(
        `failed to evaluate revision changes for ${position}`,
        this.#resolve(context, source, index),
      );
      revisions.push(revision);
      haveChanges ||= hasChanges;
    }
    return { revisions, haveChanges };
  }

  async #contextOf(query: ManifestQuery): Promise<Context> {
    const { settings, database, liveState, namespace } = this.#options;
    const { application, project, sources, revisions, signal } = query;
    const { spec } = application;
    const cluster = await withContext(
      'failed to get destination cluster',
      database.getDestinationCluster(spec.destination),
    );
    const { kubeVersion, apiVersions } =
      query.sendRuntimeState === false
        ? { kubeVersion: '', apiVersions: [] }
        : await withContext(
            `failed to get cluster version for cluster "${cluster.server}"`,
            liveState.getCluster(cluster, signal),
          );
    const refSources = await withContext(
      'failed to get ref sources',
      getRefSources(sources, spec.project ?? '', (url, name) => database.getRepository(url, name), revisions),
    );
    return {
      ...query,
      common: {
        appLabelKey: settings.getAppInstanceLabelKey(),
        appName: instanceName(application, namespace),
        namespace: spec.destination.namespace ?? '',
        trackingMethod: settings.getTrackingMethod(),
        installationID: settings.getInstallationId(),
        kubeVersion,
        apiVersions: [...apiVersions],
        hasMultipleSources: hasMultipleSources(spec),
      },
      sourceIntegrity: effectiveSourceIntegrity(project, this.#logger),
      refSources,
      syncedRefSources: hasMultipleSources(spec)
        ? getSyncedRefSources(refSources, sources, application.status?.sync?.revisions ?? [])
        : new Map(),
    };
  }

  #repositoryOf(source: ApplicationSource, project: AppProject): Promise<Repository> {
    return withContext(
      `failed to get repo "${sanitizeRepoUrl(source.repoURL)}"`,
      this.#options.database.getRepository(source.repoURL, project.metadata.name ?? ''),
    );
  }

  async #resolve(
    context: Context,
    source: ApplicationSource,
    index: number,
  ): Promise<{ revision: string; hasChanges: boolean }> {
    const { application, project, sources, revisions, refSources, noRevisionCache = false, signal } = context;
    const given = revisions.length < sources.length ? '' : revisions[index];
    const revision = given || (source.targetRevision ?? '');
    // Changes of a source that others refer to are found together with those.
    if (isRefSource(source)) return { revision, hasChanges: false };

    const { syncedRevision, isDry } = syncedRevisionOf(application, source, index);
    const isSynced = (candidate: string): boolean =>
      candidate !== '' && candidate === syncedRevision && refSources.size === 0;
    if (isSynced(revision)) return { revision, hasChanges: false };
    const repo = await this.#repositoryOf(source, project);
    const options = signal ? { signal } : {};

    if (syncedRevision !== '' && annotationOf(application, MANIFEST_GENERATE_PATHS_ANNOTATION)) {
      const answer = await withContext(
        'failed to update revision for paths',
        this.#options.repoService.updateRevisionForPaths(
          {
            ...context.common,
            repo,
            revision,
            syncedRevision,
            noRevisionCache,
            paths: refreshPathsOf(application, source),
            applicationSource: source,
            refSources: Object.fromEntries(refSources),
            syncedRefSources: Object.fromEntries(context.syncedRefSources),
            ...(context.sourceIntegrity ? { sourceIntegrity: context.sourceIntegrity } : {}),
          },
          options,
        ),
      );
      return { revision: answer.revision || revision, hasChanges: answer.changes ?? false };
    }
    if (!isDry) return { revision, hasChanges: true };
    const answer = await withContext(
      'failed to resolve revision',
      this.#options.repoService.resolveRevision(
        {
          repo,
          app: application,
          ambiguousRevision: revision,
          sourceIndex: DRY_SOURCE_INDEX,
          noRevisionCache,
        },
        options,
      ),
    );
    const resolved = answer.revision ?? '';
    return { revision: resolved, hasChanges: !isSynced(resolved) };
  }
}

/** Stands for the dry source of a hydrator in requests to the repo server. */
const DRY_SOURCE_INDEX = -1;

/** The revision that the last comparison used for a source. */
function syncedRevisionOf(
  { spec, status }: Application,
  source: ApplicationSource,
  index: number,
): { syncedRevision: string; isDry: boolean } {
  if (spec.sourceHydrator) {
    if (sameSource(source, drySourceOf(spec.sourceHydrator)))
      return { syncedRevision: status?.sourceHydrator?.lastComparedDryRevision ?? '', isDry: true };
  } else if (hasMultipleSources(spec)) {
    return { syncedRevision: status?.sync?.revisions?.[index] ?? '', isDry: false };
  }
  return { syncedRevision: status?.sync?.revision ?? '', isDry: false };
}

function generationError({ spec }: Application, position: string, cause: unknown): ArgoError {
  const error = wrapError(`failed to generate manifest for ${position}`, cause);
  const { hydrateTo, syncSource } = spec.sourceHydrator ?? {};
  if (!hydrateTo || !error.message.includes('app path does not exist')) return error;
  return new ArgoError(
    error.code,
    `${error.message} - waiting for an external process to update ${syncSource?.targetBranch} from ${hydrateTo.targetBranch}`,
    { cause },
  );
}

/** Reads JSON texts with one object each; empty ones are left out. */
export const parseManifests = (texts: readonly string[]): KubernetesObject[] =>
  texts.filter((text) => text !== '' && text !== 'null').map(parseManifest);

function parseManifest(text: string): KubernetesObject {
  const object = parseJsonObject(text);
  if (!object.kind) throw new ArgoError('INVALID_ARGUMENT', `Object 'Kind' is missing in '${text}'`);
  return object as KubernetesObject;
}

/** Says in signature problems which source they are about. */
function withSourceName(response: ManifestResponse, name: string): ManifestResponse {
  const checks = response.sourceIntegrityResult?.Checks;
  if (!checks) return response;
  return {
    ...response,
    sourceIntegrityResult: {
      Checks: checks.map((check) => ({
        ...check,
        Problems: check.Problems?.map((problem) => `${name}: ${problem}`) ?? null,
      })),
    },
  };
}
