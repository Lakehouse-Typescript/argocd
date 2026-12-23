/** Generates the manifests of an application for clients, with the values of secrets hidden. */
import type { ApplicationSource, AppProject, HelmOptions, RepoCreds, Repository } from '../../api/types.ts';
import {
  drySourceOf,
  hasMultipleSources,
  instanceName,
  isOciSource,
  MANIFEST_GENERATE_PATHS_ANNOTATION,
  sourceOf,
  sourcesOf,
} from '../../application/index.ts';
import { apiVersionStrings } from '../../cluster/discovery.ts';
import { hideSecretData } from '../../diff/index.ts';
import { parseJsonObject, stringifyJson } from '../../json/index.ts';
import { annotationOf, gvkOf, type KubernetesObject } from '../../kube/types.ts';
import { getPermittedRepos, getPermittedReposCredentials, getRefSources } from '../../project/index.ts';
import type { ManifestRequest, ManifestRequestWithFiles, ManifestResponse } from '../../repo/types.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import type { ClusterAccess } from '../cluster-clients.ts';
import { type ApplicationContext, invalid, type Parts, step } from './context.ts';
import type { FoundApplication } from './finder.ts';
import { destinationOf } from './state.ts';

/** What the repo server has to know beside the source: only what the project of the application may use. */
interface RequestSettings {
  readonly helmRepos: Repository[];
  readonly helmCredentials: RepoCreds[];
  readonly ociRepos: Repository[];
  readonly ociCredentials: RepoCreds[];
  readonly helmOptions: HelmOptions;
  readonly enabledSourceTypes: Record<string, boolean>;
}

/** Collects the settings for requests to the repo server. */
export async function requestSettings(
  { database, settings }: Pick<ApplicationContext, 'database' | 'settings'>,
  project: AppProject,
): Promise<RequestSettings> {
  const permitted = async (context: string, list: () => Promise<Repository[]>): Promise<Repository[]> =>
    getPermittedRepos(project, await step(context, list));
  const permittedCredentials = async (
    context: string,
    list: () => Promise<RepoCreds[]>,
  ): Promise<RepoCreds[]> => getPermittedReposCredentials(project, await step(context, list));
  return {
    helmRepos: await permitted('error listing helm repositories', () => database.listHelmRepositories()),
    helmCredentials: await permittedCredentials('error getting helm repository credentials', () =>
      database.getAllHelmRepositoryCredentials(),
    ),
    helmOptions: await step('error getting helm settings', () => settings.getHelmSettings()),
    enabledSourceTypes: await step('error getting settings enabled source types', () =>
      settings.getEnabledSourceTypes(),
    ),
    ociRepos: await permitted('failed to list OCI repositories', () => database.listOciRepositories()),
    ociCredentials: await permittedCredentials('failed to get OCI credentials', () =>
      database.getAllOciRepositoryCredentials(),
    ),
  };
}

/** Everything that a cluster serves, as `group/version` and `group/version/Kind`. */
export const apiVersionsOf = async ({ discovery }: ClusterAccess, signal?: AbortSignal): Promise<string[]> =>
  apiVersionStrings(await discovery.watchableResources({ preferred: false, signal }), true);

/** The parts of a request that are the same for all sources of an application. */
async function commonRequest(
  { context }: Parts,
  { application, project }: FoundApplication,
  { signal }: ServerCall,
): Promise<Omit<ManifestRequest, 'repo' | 'revision' | 'applicationSource'>> {
  const { settings, namespace } = context;
  const { access } = await destinationOf(context, application, project);
  const kubeVersion = await step('error getting server version', () => access.discovery.kubeVersion(signal));
  const apiVersions = await step('error getting API resources', () => apiVersionsOf(access, signal));
  return {
    appLabelKey: settings.getAppInstanceLabelKey(),
    appName: instanceName(application, namespace),
    namespace: application.spec.destination.namespace ?? '',
    kustomizeOptions: await step('error getting kustomize settings', () => settings.getKustomizeSettings()),
    kubeVersion,
    apiVersions,
    trackingMethod: settings.getTrackingMethod(),
    projectName: project.metadata.name ?? '',
    projectSourceRepos: project.spec.sourceRepos ?? [],
    annotationManifestGeneratePaths: annotationOf(application, MANIFEST_GENERATE_PATHS_ANNOTATION) ?? '',
  };
}

/** The sources to generate, at the revisions that the client wants to see. */
function wantedSources(
  { application: { spec } }: FoundApplication,
  query: messages.ApplicationManifestQuery,
): ApplicationSource[] {
  if (!hasMultipleSources(spec)) {
    const { sourceHydrator } = spec;
    const source = sourceHydrator ? drySourceOf(sourceHydrator) : sourceOf(spec);
    return [query.revision ? { ...source, targetRevision: query.revision } : source];
  }
  const sources = [...sourcesOf(spec)];
  for (const [index, targetRevision] of revisionsByIndex(query, sources.length))
    sources[index] = { ...(sources[index] ?? { repoURL: '' }), targetRevision };
  return sources;
}

/** Which sources get another revision. Clients name the sources by their position, counted from 1. */
export function revisionsByIndex(
  {
    sourcePositions = [],
    revisions = [],
  }: Pick<messages.ApplicationManifestQuery, 'sourcePositions' | 'revisions'>,
  sourceCount: number,
): Map<number, string> {
  return new Map(
    sourcePositions.map((position, i) => {
      if (position <= 0 || position > sourceCount) throw invalid('source position is out of range');
      const revision = revisions[i];
      if (revision === undefined) throw invalid(`source position ${position} has no revision`);
      return [position - 1, revision];
    }),
  );
}

const requireName = (name: string | undefined): void => {
  if (!name) throw invalid('invalid request: application name is missing');
};

/** Generates the manifests from the repositories. */
export async function getManifests(
  parts: Parts,
  query: messages.ApplicationManifestQuery,
  call: ServerCall,
): Promise<ManifestResponse> {
  const { context, finder } = parts;
  const { database, repoService, settings } = context;
  requireName(query.name);
  const found = await finder.known(call, 'get', query);
  const { application, project } = found;
  const known = await requestSettings(context, project);
  const common = await commonRequest(parts, found, call);
  const sources = wantedSources(found, query);
  const refSources = await step('failed to get ref sources', () =>
    getRefSources(sources, application.spec.project, (url, name) => database.getRepository(url, name)),
  );
  const manifests: string[] = [];
  for (const source of sources) {
    const repo = await step('error getting repository', () =>
      database.getRepository(source.repoURL, project.metadata.name ?? ''),
    );
    // An OCI artifact may be a chart that has other OCI charts as dependencies.
    const isOci = isOciSource(source);
    const request: ManifestRequest = {
      ...common,
      repo,
      revision: source.targetRevision ?? '',
      applicationSource: source,
      repos: [...known.helmRepos, ...(isOci ? known.ociRepos : [])],
      helmRepoCreds: [...known.helmCredentials, ...(isOci ? known.ociCredentials : [])],
      helmOptions: known.helmOptions,
      enabledSourceTypes: known.enabledSourceTypes,
      hasMultipleSources: hasMultipleSources(application.spec),
      refSources: Object.fromEntries(refSources),
      installationID: settings.getInstallationId(),
      noCache: query.noCache ?? false,
    };
    const response = await step('error generating manifests', () =>
      repoService.generateManifest(request, { signal: call.signal }),
    );
    manifests.push(...(response.manifests ?? []));
  }
  return { manifests: await withoutSecrets(manifests, context) };
}

/** Generates the manifests from files that the client sends as an archive, piece by piece. */
export async function getManifestsWithFiles(
  parts: Parts,
  requests: AsyncIterable<messages.ApplicationManifestQueryWithFilesWrapper>,
  call: ServerCall,
): Promise<ManifestResponse> {
  const { context, finder } = parts;
  const iterator = requests[Symbol.asyncIterator]();
  const first = await step('error getting query: failed to receive header', () => iterator.next());
  const query = first.done ? undefined : first.value.query;
  if (first.done) throw invalid('error getting query: failed to receive header: EOF');
  if (query === undefined) throw invalid('error getting query: error getting stream query: query is nil');
  requireName(query.name);
  const found = await finder.known(call, 'get', query);
  const { application, project } = found;
  const known = await requestSettings(context, project);
  const common = await commonRequest(parts, found, call);
  const source = sourceOf(application.spec);
  const repo = await step('error getting repository', () =>
    context.database.getRepository(source.repoURL, project.metadata.name ?? ''),
  );
  const request: ManifestRequest = {
    ...common,
    repo,
    revision: source.targetRevision ?? '',
    applicationSource: source,
    repos: known.helmRepos,
    helmRepoCreds: known.helmCredentials,
    helmOptions: known.helmOptions,
    enabledSourceTypes: known.enabledSourceTypes,
  };

  // The repo server only gets to know that its input ended early, so the reason is kept here.
  let failure: { error: unknown } | undefined;
  async function* pieces(): AsyncGenerator<ManifestRequestWithFiles, void, undefined> {
    yield { request };
    yield { metadata: { checksum: query?.checksum ?? '' } };
    try {
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        const { chunk } = next.value;
        if (chunk === undefined) throw invalid('error getting stream chunk: chunk is nil');
        yield { chunk: { chunk: chunk.chunk } };
      }
    } catch (error) {
      failure = { error };
      throw error;
    }
  }
  const response = await step('error generating manifests', () =>
    context.repoService.generateManifestWithFiles(pieces(), { signal: call.signal }),
  ).catch((error: unknown) =>
    step('error sending repo stream', () => {
      throw failure?.error ?? error;
    }),
  );
  return { ...response, manifests: await withoutSecrets(response.manifests ?? [], context) };
}

/** True for a Secret of the core group. */
export const isSecret = (object: unknown): boolean => {
  const { group, kind } = gvkOf(object);
  return kind === 'Secret' && group === '';
};

const withoutSecrets = (
  manifests: readonly string[],
  { settings }: Pick<ApplicationContext, 'settings'>,
): Promise<string[]> =>
  Promise.all(
    manifests.map(async (manifest) => {
      const object = await step('error parsing manifest metadata', () => parseJsonObject(manifest));
      if (!isSecret(object)) return manifest;
      const { target } = await step('error hiding secret data', () =>
        hideSecretData(object as KubernetesObject, undefined, settings.getSensitiveAnnotations()),
      );
      return stringifyJson(target);
    }),
  );

/** A live object as users may see it: the values of a secret are hidden. */
export async function withHiddenValues(
  object: KubernetesObject,
  { settings }: Pick<ApplicationContext, 'settings'>,
): Promise<KubernetesObject> {
  if (!isSecret(object)) return object;
  const { live } = await step('error replacing secret values', () =>
    hideSecretData(undefined, object, settings.getSensitiveAnnotations()),
  );
  return live ?? object;
}
