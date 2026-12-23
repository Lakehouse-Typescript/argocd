/** Decides whether an application needs hydration. */
import type { Application } from '../api/types.ts';
import { requestedHydration, sameValue } from '../application/index.ts';

/** Time without new attempts after a failure, unless there is something new to try. */
const RETRY_AFTER_MS = 2 * 60 * 1000;

/** The answer to whether an application needs hydration. */
export interface Decision {
  isNeeded: boolean;
  /** For the log. */
  reason: string;
  /** True while a hydration runs. It takes care of requests that came before. */
  isRunning?: boolean;
  /** The revision the dry source has now, if that had to be found out. */
  revision?: string;
}

/** Result of comparing the dry source with the last revision that was looked at. */
export interface RevisionCheck {
  hasChanges: boolean;
  revision: string;
}

/** True when the time is longer ago than the given number of milliseconds. A missing time is infinitely long ago. */
export const isOlderThan = (time: string | undefined, milliseconds: number): boolean =>
  !time || Date.now() - Date.parse(time) > milliseconds;

/**
 * Decides from the status and the annotations of an application. Only where these leave it open, `checkRevision` is
 * called; it answers `undefined` when it cannot tell.
 */
export async function decide(
  application: Application,
  checkRevision: (isRequested: boolean) => Promise<RevisionCheck | undefined>,
): Promise<Decision> {
  const { sourceHydrator } = application.spec;
  if (!sourceHydrator) return no('source hydrator not configured');
  const { currentOperation, lastComparedDryRevision } = application.status?.sourceHydrator ?? {};
  if (!currentOperation) return yes('no previous hydrate operation');
  const { phase, finishedAt } = currentOperation;
  if (phase === 'Hydrating') return { ...no('hydration operation already in progress'), isRunning: true };
  const requested = requestedHydration(application);
  if (requested === 'hard') return yes('hard hydrate requested');
  if (!sameValue(sourceHydrator, currentOperation.sourceHydrator)) return yes('spec.sourceHydrator differs');
  if (phase === 'Failed') {
    if (requested) return yes('retrying previous failed hydration');
    if (finishedAt && isOlderThan(finishedAt, RETRY_AFTER_MS)) {
      return yes('previous hydrate operation failed more than 2 minutes ago');
    }
    // Every revision would count as a new one, so that the attempts would follow each other without a pause.
    if (!lastComparedDryRevision) return no('previous hydrate operation failed');
  }
  if (!lastComparedDryRevision) return yes('new revision may have changes');
  const check = await checkRevision(requested !== undefined);
  if (!check) return no('cannot determine if hydration is needed');
  const { hasChanges, revision } = check;
  return { ...(hasChanges ? yes('new revision may have changes') : no('hydration not needed')), revision };
}

const yes = (reason: string): Decision => ({ isNeeded: true, reason });
const no = (reason: string): Decision => ({ isNeeded: false, reason });
