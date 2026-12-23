/** Checks the spec of an application against its project, and brings it into the form that is stored. */
import type {
  Application,
  ApplicationCondition,
  ApplicationSource,
  ApplicationSourceDirectory,
  ApplicationSpec,
  AppProject,
  RefTarget,
  Repository,
  SourceHydrator,
} from '../api/types.ts';
import {
  DEFAULT_PROJECT,
  drySourceOf,
  hasMultipleSources,
  sourceOf,
  syncSourceOf,
} from '../application/index.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { sanitizeRepoUrl } from '../git/url.ts';
import { own } from '../json/index.ts';
import { annotationOf } from '../kube/types.ts';
import { wrapCause } from '../settings/status-error.ts';
import { validateExternalUrl } from '../settings/urls.ts';
import { type ClusterGetter, getDestinationCluster } from './destinations.ts';
import { isDestinationPermitted, isSourcePermitted, type ProjectClusters } from './permissions.ts';
import { sourceText } from './source-text.ts';

/** Links an application to the Argo CD instance that manages it. */
export const MANAGED_BY_URL_ANNOTATION = 'argocd.argoproj.io/managed-by-url';

/** What {@link validatePermissions} looks up. */
export interface PermissionSource extends ClusterGetter {
  getProjectClusters: ProjectClusters;
}

const invalidSpec = (message: string): ApplicationCondition => ({ type: 'InvalidSpecError', message });

/** The first problem of a source; with several sources one may only be a reference. */
function checkSource(source: ApplicationSource, isOneOfMany: boolean): string | undefined {
  const { repoURL, path, chart, ref, targetRevision } = source;
  if (isOneOfMany && (!repoURL || (!path && !chart && !ref)))
    return `spec.source.repoURL and either source.path, source.chart, or source.ref are required for source ${sourceText(source)}`;
  if (!isOneOfMany && (!repoURL || (!path && !chart)))
    return 'spec.source.repoURL and either spec.source.path or spec.source.chart are required';
  if (chart && !targetRevision)
    return 'spec.source.targetRevision is required if the manifest source is a helm chart';
  return undefined;
}

function checkHydrator({ drySource, syncSource, hydrateTo }: SourceHydrator): string[] {
  const problems: string[] = [];
  if (!drySource.repoURL) problems.push('spec.sourceHydrator.drySource.repoURL is required');
  if (!syncSource.targetBranch) problems.push('spec.sourceHydrator.syncSource.targetBranch is required');
  if (hydrateTo && !hydrateTo.targetBranch) {
    problems.push(
      'when spec.sourceHydrator.hydrateTo is set, spec.sourceHydrator.hydrateTo.targetBranch is required',
    );
  }
  return problems;
}

/** Problems of the sources; `isComplete` is false when something is missing, which ends the validation. */
function checkSources(
  spec: ApplicationSpec,
  project: AppProject,
): { problems: string[]; isComplete: boolean } {
  const name = project.metadata.name ?? '';
  const problems: string[] = [];
  if (spec.sourceHydrator) {
    const missing = checkHydrator(spec.sourceHydrator);
    if (missing.length > 0) return { problems: missing, isComplete: false };
    const dry = drySourceOf(spec.sourceHydrator);
    const sync = syncSourceOf(spec.sourceHydrator);
    if (!isSourcePermitted(project, dry))
      problems.push(`application repo ${dry.repoURL} is not permitted in project '${name}'`);
    if (sync.repoURL !== dry.repoURL && !isSourcePermitted(project, sync))
      problems.push(`sync source repo ${sync.repoURL} is not permitted in project '${name}'`);
    return { problems, isComplete: true };
  }
  const isOneOfMany = hasMultipleSources(spec);
  for (const source of isOneOfMany ? (spec.sources ?? []) : [sourceOf(spec)]) {
    const problem = checkSource(source, isOneOfMany);
    if (problem !== undefined) return { problems: [...problems, problem], isComplete: false };
    if (!isSourcePermitted(project, source))
      problems.push(`application repo ${source.repoURL} is not permitted in project '${name}'`);
  }
  return { problems, isComplete: true };
}

/**
 * Checks that an application has all it needs, that its cluster exists and that its project allows its sources and
 * destination. Returns `InvalidSpecError` conditions, none when all is well.
 */
export function validatePermissions(
  spec: ApplicationSpec,
  project: AppProject,
  source: PermissionSource,
): ApplicationCondition[] {
  const { problems, isComplete } = checkSources(spec, project);
  if (!isComplete) return problems.map(invalidSpec);
  const { destination } = spec;
  const namespace = destination.namespace ?? '';
  let cluster: ReturnType<typeof getDestinationCluster>;
  try {
    cluster = getDestinationCluster(destination, source);
  } catch (error) {
    return [...problems, errorMessage(error)].map(invalidSpec);
  }
  const isPermitted = isDestinationPermitted(project, cluster, namespace, (name) =>
    source.getProjectClusters(name),
  );
  if (!isPermitted) {
    const server = destination.name ? cluster.name : cluster.server;
    problems.push(
      `application destination server '${server}' and namespace '${namespace}' do not match any of the allowed destinations in project '${project.metadata.name ?? ''}'`,
    );
  }
  return problems.map(invalidSpec);
}

/** Checks that the `managed-by-url` annotation has an `http` or `https` URL. */
export function validateManagedByUrl(app: Pick<Application, 'metadata'>): ApplicationCondition[] {
  const url = annotationOf(app, MANAGED_BY_URL_ANNOTATION) ?? '';
  try {
    validateExternalUrl(url);
    return [];
  } catch (error) {
    return [invalidSpec(`invalid managed-by URL: ${errorMessage(error)}`)];
  }
}

const isEmpty = (value: unknown): boolean =>
  !value || (typeof value === 'object' && Object.keys(value).length === 0);

const HELM_FIELDS = [
  'version',
  'releaseName',
  'valueFiles',
  'parameters',
  'fileParameters',
  'values',
  'passCredentials',
  'ignoreMissingValueFiles',
  'skipCrds',
  'skipTests',
  'skipSchemaValidation',
  'kubeVersion',
  'apiVersions',
  'namespace',
];

/** Fields that keep Kustomize options from being dropped. The original does not look at the other ones. */
const KUSTOMIZE_FIELDS = [
  'namePrefix',
  'nameSuffix',
  'version',
  'namespace',
  'images',
  'replicas',
  'commonLabels',
  'commonAnnotations',
  'patches',
  'components',
  'kubeVersion',
  'apiVersions',
  'ignoreMissingComponents',
];

const hasOnlyEmpty = (value: object, fields: readonly string[]): boolean =>
  fields.every((field) => isEmpty(own(value, field)));

/** Directory options without the ones that are not set; `undefined` when nothing is left. */
function normalizeDirectory(directory: ApplicationSourceDirectory): ApplicationSourceDirectory | undefined {
  const { recurse, jsonnet, disableExtensionFilter, exclude, include } = directory;
  const hasJsonnet = jsonnet !== undefined && !hasOnlyEmpty(jsonnet, ['extVars', 'tlas', 'libs']);
  if (recurse || disableExtensionFilter || hasJsonnet) return directory;
  if (!exclude && !include) return undefined;
  return { ...(exclude && { exclude }), ...(include && { include }) };
}

/** Returns the source without empty options, so that it is easy to switch between the types of sources. */
export function normalizeSource(source: ApplicationSource): ApplicationSource {
  const { helm, kustomize, directory, ...rest } = source;
  const normalized: ApplicationSource = { ...rest };
  // An empty `valuesObject` counts as values.
  if (helm && (helm.valuesObject || !hasOnlyEmpty(helm, HELM_FIELDS))) normalized.helm = helm;
  if (kustomize && !hasOnlyEmpty(kustomize, KUSTOMIZE_FIELDS)) normalized.kustomize = kustomize;
  const kept = directory && normalizeDirectory(directory);
  if (kept) normalized.directory = kept;
  return normalized;
}

/** Returns the spec as the original stores it: with a project and without empty options. */
export function normalizeApplicationSpec(spec: ApplicationSpec): ApplicationSpec {
  const { syncPolicy, sources, source, ...rest } = spec;
  const normalized: ApplicationSpec = { ...rest, project: spec.project || DEFAULT_PROJECT };
  const hasPolicy =
    syncPolicy?.automated !== undefined ||
    syncPolicy?.retry !== undefined ||
    syncPolicy?.managedNamespaceMetadata !== undefined ||
    (syncPolicy?.syncOptions?.length ?? 0) > 0;
  if (syncPolicy && hasPolicy) normalized.syncPolicy = syncPolicy;
  if (sources && sources.length > 0) {
    normalized.sources = sources.map(normalizeSource);
    if (source) normalized.source = source;
  } else {
    if (sources) normalized.sources = sources;
    if (source) normalized.source = normalizeSource(source);
  }
  return normalized;
}

/** Finds the repository of a source, with its credentials, for a project. */
export type FindRepository = (url: string, project: string) => Promise<Repository>;

/**
 * What other sources can refer to with `$ref` in the paths of their value files. Throws INVALID_ARGUMENT for names
 * that are invalid or used twice.
 *
 * @param revisions Resolved revisions, one for each source; where one is missing, the source's own is used.
 */
export async function getRefSources(
  sources: readonly ApplicationSource[],
  project: string,
  findRepository: FindRepository,
  revisions: readonly string[] = [],
): Promise<Map<string, RefTarget>> {
  const names = new Set<string>();
  for (const { ref } of sources) {
    if (!ref) continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(ref))
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `sources.ref ${ref} cannot contain any special characters except '_' and '-'`,
      );
    if (names.has(ref))
      throw new ArgoError('INVALID_ARGUMENT', 'invalid sources: multiple sources had the same `ref` key');
    names.add(ref);
  }
  const targets = new Map<string, RefTarget>();
  for (const [index, { ref, repoURL, targetRevision = '', chart = '' }] of sources.entries()) {
    if (!ref) continue;
    let Repo: Repository;
    try {
      Repo = await findRepository(repoURL, project);
    } catch (error) {
      throw wrapCause(`failed to get repository ${sanitizeRepoUrl(repoURL)}`, error);
    }
    targets.set(`$${ref}`, { Repo, TargetRevision: revisions[index] || targetRevision, Chart: chart });
  }
  return targets;
}

/** The targets of {@link getRefSources} at the revisions of the last sync. */
export function getSyncedRefSources(
  targets: ReadonlyMap<string, RefTarget>,
  sources: readonly ApplicationSource[],
  syncRevisions: readonly string[],
): Map<string, RefTarget> {
  const synced = new Map<string, RefTarget>();
  sources.forEach(({ ref }, index) => {
    const target = ref ? targets.get(`$${ref}`) : undefined;
    if (target) synced.set(`$${ref}`, { ...target, TargetRevision: syncRevisions[index] ?? '' });
  });
  return synced;
}
