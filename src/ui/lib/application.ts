/** What the views need to know about one application. */
import type {
  Application,
  ApplicationCondition,
  ApplicationSet,
  ApplicationSource,
  ApplicationSpec,
  HealthStatusCode,
  OperationPhase,
  SyncStatusCode,
} from '../../api/types.ts';
import type { ObjectMeta } from '../../kube/types.ts';
import { shortRevision } from './links.ts';

export const HEALTH_STATUSES = [
  'Degraded',
  'Missing',
  'Progressing',
  'Unknown',
  'Suspended',
  'Healthy',
] as const;
export const SYNC_STATUSES = ['OutOfSync', 'Unknown', 'Synced'] as const;

/** How serious a condition is. */
export type Severity = 'error' | 'warning' | 'info';

/** Identifies an application or a set of applications among all namespaces. */
export const keyOf = ({ metadata }: { metadata: ObjectMeta }): string =>
  `${metadata.namespace ?? ''}/${metadata.name ?? ''}`;

export const syncStatusOf = (application: Application): SyncStatusCode =>
  application.status?.sync?.status || 'Unknown';

export const healthOf = (application: Application): HealthStatusCode =>
  application.status?.health?.status || 'Unknown';

/** The sources of an application. One with a hydrator is synced from the branch that the hydrator writes. */
export function sourcesOf(spec: ApplicationSpec): readonly ApplicationSource[] {
  const { sourceHydrator: hydrator, sources, source } = spec;
  if (hydrator)
    return [
      {
        repoURL: hydrator.syncSource.repoURL || hydrator.drySource.repoURL,
        targetRevision: hydrator.syncSource.targetBranch,
        path: hydrator.syncSource.path,
      },
    ];
  if (sources && sources.length > 0) return sources;
  return source ? [source] : [];
}

/** Whether the spec has a list of sources, also one with a single source. */
export const hasSourceList = (spec: ApplicationSpec): boolean =>
  !spec.sourceHydrator && (spec.sources?.length ?? 0) > 0;

export const isAutoSynced = ({ syncPolicy }: ApplicationSpec): boolean =>
  syncPolicy?.automated !== undefined && syncPolicy.automated.enabled !== false;

/** The cluster of an application: its name, or its address when the name is not known. */
export const clusterOf = ({ destination }: ApplicationSpec): string =>
  destination.name || destination.server || '';

/** What an application is doing or has done last. */
export type OperationSummary =
  'None' | 'Syncing' | 'Terminating' | 'Deleting' | 'Succeeded' | 'Failed' | 'Error';

const OPERATION_BY_PHASE: Readonly<Record<OperationPhase, OperationSummary>> = {
  Running: 'Syncing',
  Terminating: 'Terminating',
  Failed: 'Failed',
  Error: 'Error',
  Succeeded: 'Succeeded',
};

export function operationOf(application: Application): OperationSummary {
  if (application.metadata.deletionTimestamp) return 'Deleting';
  const state = application.status?.operationState;
  // A requested operation is in `operation` until the controller has taken it up.
  if (application.operation && state?.phase !== 'Running' && state?.phase !== 'Terminating') return 'Syncing';
  return state?.phase ? OPERATION_BY_PHASE[state.phase] : 'None';
}

/** True while the application is syncing or being deleted. */
export const isBusy = (application: Application): boolean =>
  ['Syncing', 'Terminating', 'Deleting'].includes(operationOf(application));

/** True until the controller has done what a refresh asked for. */
export const isRefreshing = ({ metadata }: { metadata: ObjectMeta }): boolean =>
  metadata.annotations?.['argocd.argoproj.io/refresh'] !== undefined;

/** The revisions that the live state was compared with, one for each source. */
export function comparedRevisions({ status }: Application): readonly string[] {
  const { revisions, revision } = status?.sync ?? {};
  if (revisions && revisions.length > 0) return revisions;
  return revision ? [revision] : [];
}

/** The target of the first source and what it resolves to: `main (47e2a1b)`. */
export function describeRevision(application: Application, isTargetOnly = false): string {
  const [source] = sourcesOf(application.spec);
  const target = source?.targetRevision || (source?.chart ? 'latest' : 'HEAD');
  const [revision = ''] = comparedRevisions(application);
  const short = shortRevision(revision);
  const suffix = isTargetOnly || short === '' || revision.startsWith(target) ? '' : ` (${short})`;
  return `${source?.tagPrefix ?? ''}${target}${suffix}`;
}

/** Where a source points to inside its repository. */
export const locationOf = (source: ApplicationSource): string =>
  source.chart || (source.path === '.' || !source.path ? '/' : source.path);

/** The type of a condition ends with what it means. */
export function severityOf({ type }: ApplicationCondition): Severity {
  if (type.endsWith('Error')) return 'error';
  return type.endsWith('Warning') ? 'warning' : 'info';
}

/** Health of a set. Its controller only writes conditions. */
export function setHealthOf({ status }: ApplicationSet): HealthStatusCode {
  if (status?.health?.status) return status.health.status;
  const has = (type: string): boolean =>
    status?.conditions?.some((condition) => condition.type === type && condition.status === 'True') ?? false;
  if (has('ErrorOccurred')) return 'Degraded';
  if (has('RolloutProgressing')) return 'Progressing';
  return has('ResourcesUpToDate') ? 'Healthy' : 'Unknown';
}

/** The name of an application in rules of RBAC. */
export const rbacName = ({ spec, metadata }: Application): string =>
  [spec.project, metadata.namespace, metadata.name].filter(Boolean).join('/');
