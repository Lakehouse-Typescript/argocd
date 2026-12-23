/** What the fields of an Application mean: its sources, names, conditions, finalizers and requests in annotations. */
import type {
  Application,
  ApplicationCondition,
  ApplicationConditionType,
  ApplicationSource,
  ApplicationSpec,
  ApplicationStatus,
  ComparedTo,
  SourceHydrator,
} from '../api/types.ts';
import { compareStrings, isObject, own } from '../json/index.ts';
import { annotationOf } from '../kube/types.ts';
import { DELETION_APPROVED_ANNOTATION } from '../sync/annotations.ts';

/** Project of applications that name none. */
export const DEFAULT_PROJECT = 'default';
/** Address of the cluster Argo CD runs in. */
export const IN_CLUSTER_SERVER = 'https://kubernetes.default.svc';
/** Name of the cluster Argo CD runs in. */
export const IN_CLUSTER_NAME = 'in-cluster';
/** Asks the controller for a refresh; `hard` also ignores cached manifests. */
export const REFRESH_ANNOTATION = 'argocd.argoproj.io/refresh';
/** When the refresh was asked for, so that another request during a refresh is not lost. */
export const REFRESH_TIME_ANNOTATION = 'argocd.argoproj.io/refresh-timestamp';
/** Asks the controller to hydrate the application's dry source again. */
export const HYDRATE_ANNOTATION = 'argocd.argoproj.io/hydrate';
/** When the hydration was asked for. */
export const HYDRATE_TIME_ANNOTATION = 'argocd.argoproj.io/hydrate-timestamp';
/** Paths that matter for an application, so that other commits need no comparison. */
export const MANIFEST_GENERATE_PATHS_ANNOTATION = 'argocd.argoproj.io/manifest-generate-paths';
/** Options of the comparison, such as `ServerSideDiff=true` or `IgnoreExtraneous`. */
export const COMPARE_OPTIONS_ANNOTATION = 'argocd.argoproj.io/compare-options';

/** Finalizer that deletes the resources of an application together with it. */
export const RESOURCES_FINALIZER = 'resources-finalizer.argocd.argoproj.io';
/** Finalizer that runs the PreDelete hooks. */
export const PRE_DELETE_FINALIZER = 'pre-delete-finalizer.argocd.argoproj.io';
/** Finalizer that runs the PostDelete hooks. */
export const POST_DELETE_FINALIZER = 'post-delete-finalizer.argocd.argoproj.io';

/** The finalizers that make deletion cascade: the plain one, and those with a propagation policy. */
export const RESOURCE_FINALIZERS: readonly string[] = [
  RESOURCES_FINALIZER,
  `${RESOURCES_FINALIZER}/foreground`,
  `${RESOURCES_FINALIZER}/background`,
];

// ---------------------------------------------------------------------------------------------------------------
// Names

type Named = Pick<Application, 'metadata'>;

/** Name in tracking values: `<namespace>_<name>`, or just the name in Argo CD's own namespace. */
export function instanceName(application: Named, controlPlaneNamespace: string): string {
  const { namespace, name = '' } = application.metadata;
  return !namespace || namespace === controlPlaneNamespace ? name : `${namespace}_${name}`;
}

/** `<namespace>/<name>` */
export function qualifiedName(application: Named): string {
  const { namespace, name = '' } = application.metadata;
  return namespace ? `${namespace}/${name}` : name;
}

/** The project's name; an empty one means `default`. */
export const projectOf = (application: Pick<Application, 'spec'>): string =>
  application.spec.project || DEFAULT_PROJECT;

// ---------------------------------------------------------------------------------------------------------------
// Sources

/** True when the application uses `sources` rather than `source`. */
export const hasMultipleSources = (spec: ApplicationSpec): boolean =>
  !spec.sourceHydrator && (spec.sources?.length ?? 0) > 0;

/** Every source the application is synced from. */
export function sourcesOf(spec: ApplicationSpec): ApplicationSource[] {
  if (spec.sourceHydrator) return [syncSourceOf(spec.sourceHydrator)];
  if (hasMultipleSources(spec)) return spec.sources ?? [];
  return spec.source ? [spec.source] : [];
}

/** The first source, or an empty one. */
export const sourceOf = (spec: ApplicationSpec): ApplicationSource => sourcesOf(spec)[0] ?? { repoURL: '' };

/** The branch with hydrated manifests, which is what gets synced. */
export function syncSourceOf(hydrator: SourceHydrator): ApplicationSource {
  const { repoURL, path, targetBranch } = hydrator.syncSource;
  return { repoURL: repoURL || hydrator.drySource.repoURL, path, targetRevision: targetBranch };
}

/** The source that manifests are hydrated from. */
export const drySourceOf = (hydrator: SourceHydrator): ApplicationSource => ({ ...hydrator.drySource });

/** The branch that hydrated manifests are written to. */
export const hydrateToSourceOf = (hydrator: SourceHydrator): ApplicationSource => ({
  ...syncSourceOf(hydrator),
  targetRevision: hydrator.hydrateTo?.targetBranch ?? hydrator.syncSource.targetBranch,
});

/** True for a source that is pulled from an OCI registry. */
export const isOciSource = (source: ApplicationSource): boolean => source.repoURL.startsWith('oci://');
/** True for a source that other sources refer to by name. */
export const isRefSource = (source: ApplicationSource): boolean => Boolean(source.ref);
/** True for a chart from a Helm repository. */
export const isChartSource = (source: ApplicationSource): boolean => Boolean(source.chart);

/** What a comparison with these sources records in the status. */
export function comparedTo(
  spec: ApplicationSpec,
  sources: readonly ApplicationSource[],
  isMultiSource = hasMultipleSources(spec),
): ComparedTo {
  const [source] = sources;
  return {
    ...(isMultiSource ? { sources: [...sources] } : source ? { source } : {}),
    destination: spec.destination,
    ...(spec.ignoreDifferences ? { ignoreDifferences: spec.ignoreDifferences } : {}),
  };
}

/** The revisions of the last comparison, one for each source. */
export function syncedRevisions(status: ApplicationStatus | undefined): string[] {
  const { revision, revisions = [] } = status?.sync ?? {};
  if (revisions.length > 0) return revisions;
  return revision ? [revision] : [];
}

/** True when the last comparison is older than the given time, or there was none; 0 means that it never expires. */
export function isExpired(
  status: ApplicationStatus | undefined,
  milliseconds: number,
  now = Date.now(),
): boolean {
  if (!status?.reconciledAt) return true;
  return milliseconds > 0 && Date.parse(status.reconciledAt) + milliseconds < now;
}

/** True for lists of the same options, and for equal parts of a spec: fields with empty values count as missing. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (isEmptyValue(a) && isEmptyValue(b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => item === b[i] || sameValue(item, b[i]));
  if (isObject(a) && isObject(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
      sameValue(own(a, key), own(b, key)),
    );
  return a === b;
}

const isEmptyValue = (value: unknown): boolean => !value || (Array.isArray(value) && value.length === 0);

/** True for equal sources. The order of plugin parameters matters, that of Helm parameters too. */
export const sameSource = (a: ApplicationSource | undefined, b: ApplicationSource | undefined): boolean =>
  sameValue(a, b);

// ---------------------------------------------------------------------------------------------------------------
// Options and requests

/** True when a list of sync options has exactly this option, such as `Prune=false`. */
export const hasOption = (options: readonly string[] | undefined, option: string): boolean =>
  options?.includes(option) ?? false;

/** The value of the first option of the form `key=value`. */
export const optionValue = (options: readonly string[] | undefined, key: string): string | undefined =>
  options?.find((option) => option.startsWith(`${key}=`))?.slice(key.length + 1);

/** The refresh an annotation asks for. */
export function requestedRefresh(application: Named): 'normal' | 'hard' | undefined {
  const type = annotationOf(application, REFRESH_ANNOTATION);
  if (type === undefined) return undefined;
  return type === 'hard' ? 'hard' : 'normal';
}

/** The hydration an annotation asks for. */
export function requestedHydration(application: Named): 'normal' | 'hard' | undefined {
  const type = annotationOf(application, HYDRATE_ANNOTATION);
  if (type === undefined) return undefined;
  return type === 'hard' ? 'hard' : 'normal';
}

/** True when somebody approved deletions at or after the given time. */
export function isDeletionConfirmed(application: Named, since: string): boolean {
  const approved = annotationOf(application, DELETION_APPROVED_ANNOTATION);
  // Go only accepts RFC 3339 here; Date.parse also takes other notations.
  if (!approved || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(approved)) return false;
  return Date.parse(approved) >= Date.parse(since);
}

/** True when the metadata wanted for the managed namespace differs from that of the last sync. */
export function hasChangedNamespaceMetadata(application: Application): boolean {
  const wanted = application.spec.syncPolicy?.managedNamespaceMetadata;
  const result = application.status?.operationState?.syncResult;
  return wanted !== undefined && result !== undefined && !sameValue(wanted, result.managedNamespaceMetadata);
}

// ---------------------------------------------------------------------------------------------------------------
// Finalizers

/** The finalizer that makes deletion cascade, with the propagation policy as its last part. */
export const cascadingFinalizer = (application: Named): string | undefined =>
  application.metadata.finalizers?.find((finalizer) => RESOURCE_FINALIZERS.includes(finalizer));

/** True when a finalizer is set. */
export const hasFinalizer = (application: Named, finalizer: string): boolean =>
  application.metadata.finalizers?.includes(finalizer) ?? false;

// ---------------------------------------------------------------------------------------------------------------
// Conditions

/** True for conditions that keep an application from being compared or synced. */
export const isErrorCondition = (condition: ApplicationCondition): boolean =>
  condition.type.endsWith('Error');

/** `Type: message` of each condition, joined with semicolons. */
export const formatConditions = (conditions: readonly ApplicationCondition[]): string =>
  conditions.map(({ type, message }) => `${type}: ${message}`).join(';');

/**
 * Returns the conditions after an evaluation of some types. Conditions of other types stay, and a condition that is
 * already there keeps its time.
 */
export function mergeConditions(
  existing: readonly ApplicationCondition[],
  found: readonly ApplicationCondition[],
  evaluated: readonly ApplicationConditionType[],
  now: string,
): ApplicationCondition[] {
  const timed = (condition: ApplicationCondition) => ({
    ...condition,
    lastTransitionTime: condition.lastTransitionTime ?? now,
  });
  const kept = existing.filter(({ type }) => !evaluated.includes(type)).map(timed);
  const updated = found.map((condition) => {
    const previous = existing.find(({ type }) => type === condition.type);
    return previous?.message === condition.message ? previous : timed(condition);
  });
  const sortKey = ({ type, message, lastTransitionTime }: ApplicationCondition) =>
    `${type}/${message}/${lastTransitionTime}`;
  return [...kept, ...updated].sort((a, b) => compareStrings(sortKey(a), sortKey(b)));
}
