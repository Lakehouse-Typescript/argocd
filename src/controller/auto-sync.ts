/** Decides whether an application has to be synced without a user asking for it. */
import type {
  Application,
  ApplicationSource,
  Operation,
  ResourceStatus,
  SyncOperation,
  SyncStatus,
} from '../api/types.ts';
import { hasMultipleSources, sameValue, sourceOf } from '../application/index.ts';
import { withoutEmpty } from '../json/index.ts';
import { isCompleted } from '../sync/task.ts';

/** Growing pauses between attempts to undo changes that somebody makes in the cluster. */
export interface SelfHealBackoff {
  initialMs: number;
  factor: number;
  maxMs: number;
}

/** What {@link decideAutoSync} looks at. */
export interface AutoSyncQuery {
  application: Application;
  /** Outcome of the comparison. */
  syncStatus: SyncStatus;
  resources: readonly ResourceStatus[];
  /** False when no source has relevant changes since the last comparison. */
  mayHaveChanges: boolean;
  /** Pause between attempts to undo changes: always the same time, or a growing one. */
  selfHeal: number | SelfHealBackoff;
  now?: number;
}

/** What to do. */
export type AutoSyncDecision =
  | { action: 'sync'; operation: Operation; revisions: readonly string[] }
  /** Nothing now, but the application has to be looked at again after a while. */
  | { action: 'wait'; reason: string; milliseconds: number }
  /** Something keeps the application from being synced; the user should know. */
  | { action: 'warn'; message: string }
  | { action: 'skip'; reason: string };

/** Attempts after a failure, unless the application has a retry strategy. */
const DEFAULT_RETRY_LIMIT = 5;

/** True when the application is to be synced automatically. */
export const isAutoSyncEnabled = ({ spec }: Pick<Application, 'spec'>): boolean => {
  const { automated } = spec.syncPolicy ?? {};
  return automated !== undefined && automated !== null && automated.enabled !== false;
};

/** Decides about an automated sync. */
export function decideAutoSync(query: AutoSyncQuery): AutoSyncDecision {
  const { application, syncStatus, resources, mayHaveChanges, selfHeal, now = Date.now() } = query;
  const { spec, operation, metadata, status } = application;
  const { automated, retry, syncOptions } = spec.syncPolicy ?? {};
  if (!automated || !isAutoSyncEnabled(application)) return skip('automated sync is not enabled');
  if (operation) return skip('another operation is in progress');
  if (metadata.deletionTimestamp) return skip('deletion in progress');
  if (syncStatus.status !== 'OutOfSync') return skip(`application status is ${syncStatus.status}`);
  const { prune = false, selfHeal: isSelfHealing = false, allowEmpty = false } = automated;
  const changed = resources.filter((resource) => resource.status !== 'Synced');
  if (!prune && changed.every(({ requiresPruning }) => requiresPruning))
    return skip('need to prune extra resources only but automated prune is disabled');

  const isMultiSource = hasMultipleSources(spec);
  const { revision = '', revisions } = syncStatus;
  const wanted = isMultiSource ? (revisions ?? []) : [revision];
  const sync: SyncOperation = withoutEmpty<SyncOperation>({
    source: isMultiSource ? undefined : sourceOf(spec),
    revision,
    prune,
    syncOptions,
    sources: spec.sources,
    revisions,
  });

  const attempt = lastAttempt(application, wanted, mayHaveChanges);
  if (attempt) {
    const { operationState } = status ?? {};
    const revisionText = goList(attempt.revisions);
    // The same sync would most likely fail again, and it had its retries.
    if (operationState?.phase !== 'Succeeded')
      return {
        action: 'warn',
        message: `Failed last sync attempt to ${revisionText}: ${operationState?.message ?? ''}`,
      };
    if (!isSelfHealing) return skip(`most recent sync already to ${goList(wanted)}`);

    const attempts = operationState.operation.sync?.autoHealAttemptsCount ?? 0;
    const elapsed = operationState.finishedAt ? now - Date.parse(operationState.finishedAt) : 0;
    const milliseconds = selfHealDelay(selfHeal, attempts) - elapsed;
    if (milliseconds > 0) {
      const reason = `already attempted sync to ${revisionText} (retrying in ${Math.ceil(milliseconds / 1000)}s)`;
      return { action: 'wait', reason, milliseconds };
    }
    sync.autoHealAttemptsCount = attempts + 1;
    if (changed.length > 0)
      sync.resources = changed.map(({ group, kind = '', name = '' }) => ({
        ...(group ? { group } : {}),
        kind,
        name,
      }));
  }

  if (prune && !allowEmpty && resources.every(({ requiresPruning }) => requiresPruning)) {
    const message = `Skipping sync attempt to ${goList(wanted)}: auto-sync will wipe out all resources`;
    return { action: 'warn', message };
  }
  return {
    action: 'sync',
    operation: { sync, initiatedBy: { automated: true }, retry: retry ?? { limit: DEFAULT_RETRY_LIMIT } },
    revisions: wanted,
  };
}

const skip = (reason: string): AutoSyncDecision => ({ action: 'skip', reason });

/** A list the way Go prints it, which is what users know from the original's messages. */
const goList = (items: readonly string[]): string => `[${items.join(' ')}]`;

/** The last sync, if it had the same revisions and sources that a new one would have. */
function lastAttempt(
  { spec, status }: Application,
  wanted: readonly string[],
  mayHaveChanges: boolean,
): { revisions: readonly string[] } | undefined {
  const { operationState } = status ?? {};
  if (!operationState) return undefined;
  const { syncResult, phase } = operationState;
  // A sync that ended without a result most likely failed early, and would do so again.
  if (!syncResult) return isCompleted(phase) ? { revisions: [] } : undefined;
  const isMultiSource = hasMultipleSources(spec);
  const revisions = isMultiSource ? (syncResult.revisions ?? []) : [syncResult.revision];
  if (mayHaveChanges && !sameValue(revisions, wanted)) return undefined;
  const wantedSources: readonly (ApplicationSource | undefined)[] = isMultiSource
    ? (spec.sources ?? [])
    : [sourceOf(spec)];
  const syncedSources = isMultiSource ? (syncResult.sources ?? []) : [syncResult.source];
  return sameValue(wantedSources, syncedSources) ? { revisions } : undefined;
}

function selfHealDelay(pause: number | SelfHealBackoff, attempts: number): number {
  if (typeof pause === 'number') return pause;
  if (attempts === 0) return 0;
  if (attempts === 1) return pause.initialMs;
  const delay = pause.initialMs * pause.factor ** (attempts - 1);
  return pause.maxMs > 0 ? Math.min(delay, pause.maxMs) : delay;
}
