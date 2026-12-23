/** Moves the Applications of a rollout from one state to the next. */
import type {
  Application,
  ApplicationSet,
  ApplicationSetApplicationStatus,
  ApplicationSetRolloutStep,
} from '../../api/types.ts';
import { syncedRevisions } from '../../application/index.ts';
import { errorMessage } from '../../errors.ts';
import type { Logger } from '../../log.ts';
import { isRollingSync, rolloutSteps } from '../application-set.ts';
import type { NewCondition } from '../conditions.ts';
import { type Comparison, sameSpec } from './ignore-differences.ts';
import { type RolloutPlan, stepLabel } from './rollout-plan.ts';

type Status = ApplicationSetApplicationStatus;

const REVISION_AND_SPEC_CHANGED =
  'Application has pending changes (revision and spec differ), setting status to Waiting';
const REVISION_CHANGED = 'Application has pending changes, setting status to Waiting';
const SPEC_CHANGED = 'Application has pending changes (spec differs), setting status to Waiting';
const PENDING_CHANGES = new Set([REVISION_AND_SPEC_CHANGED, REVISION_CHANGED, SPEC_CHANGED]);

const timeOf = (text: string | null | undefined): number =>
  text ? Date.parse(text) : Number.NEGATIVE_INFINITY;

/** Statuses by the names of their Applications. */
export const statusesByName = ({ status }: ApplicationSet): ReadonlyMap<string, Status> =>
  new Map(status?.applicationStatus?.map((entry) => [entry.application, entry]));

/**
 * The controller starts the syncs of a rollout itself. Whoever compares a generated Application with a live one has
 * to do this first, because the live one has been written like that.
 */
export function withoutAutoSync(application: Application): Application {
  const { syncPolicy } = application.spec;
  if (!syncPolicy?.automated) return application;
  const automated = { ...syncPolicy.automated, enabled: false };
  return { ...application, spec: { ...application.spec, syncPolicy: { ...syncPolicy, automated } } };
}

/** What {@link nextStatuses} looks at. */
export interface RolloutState {
  /** The Applications in the cluster. */
  readonly applications: readonly Application[];
  readonly generated: readonly Application[];
  readonly plan: RolloutPlan;
  readonly comparison: Comparison;
  readonly logger: Logger;
}

/** The statuses that follow from what has happened to the Applications. */
export function nextStatuses(
  appSet: ApplicationSet,
  { applications, generated, plan, comparison, logger }: RolloutState,
  now: string,
): Status[] {
  const known = statusesByName(appSet);
  const wanted = new Map(generated.map((application) => [application.metadata.name, application]));
  return applications.map((application): Status => {
    const { name = '' } = application.metadata;
    const step = stepLabel(plan, name);
    const revisions = syncedRevisions(application.status);
    const old: Status = known.get(name) ?? {
      application: name,
      targetRevisions: revisions,
      lastTransitionTime: now,
      message: 'No Application status found, defaulting status to Waiting',
      status: 'Waiting',
      step,
    };
    const desired = wanted.get(name);
    const change = {
      revision: !sameList(old.targetRevisions ?? [], revisions),
      spec: desired !== undefined && isSpecChanged(comparison, application, desired, logger),
    };
    const next = nextStatus({ ...old, step }, application, revisions, change, now);
    if (next.lastTransitionTime === now && (next.status !== old.status || next.message !== old.message))
      logger.info('Progressive sync application changed status', {
        application: name,
        'status.status': old.status,
        'new_status.status': next.status,
        'new_status.message': next.message,
        'new_status.step': next.step,
      });
    return next;
  });
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

function isSpecChanged(
  comparison: Comparison,
  live: Application,
  desired: Application,
  logger: Logger,
): boolean {
  try {
    return !sameSpec(comparison, live, withoutAutoSync(desired));
  } catch (error) {
    // The next attempt would fail as well, so a changed status would never come to rest.
    const reason = 'could not compare desired and live specs; leaving progressive sync status unchanged';
    logger.warn(reason, { application: live.metadata.name ?? '', error: errorMessage(error) });
    return false;
  }
}

function nextStatus(
  old: Status,
  { status: live = {} }: Application,
  revisions: string[],
  change: { revision: boolean; spec: boolean },
  now: string,
): Status {
  const isSynced = live.sync?.status === 'Synced';
  const isHealthy = live.health?.status === 'Healthy';
  const move = (status: Status['status'], message: string): Status => ({
    ...current,
    status,
    message,
    lastTransitionTime: now,
  });
  let current = old;
  if (change.revision || change.spec) {
    const message = change.revision
      ? change.spec
        ? REVISION_AND_SPEC_CHANGED
        : REVISION_CHANGED
      : SPEC_CHANGED;
    current = { ...move('Waiting', message), targetRevisions: revisions };
  }
  if (current.status === 'Waiting') {
    // Other revisions do not always mean that there is something to sync.
    if (!isSynced) return current;
    const status = isHealthy ? 'Healthy' : 'Progressing';
    return move(status, `Application resource has synced, updating status to ${status}`);
  }
  if (current.status === 'Pending') {
    const since = timeOf(current.lastTransitionTime);
    if (live.reconciledAt && !(timeOf(live.reconciledAt) > since)) return current;
    const { operationState, conditions = [] } = live;
    if (operationState && timeOf(operationState.startedAt) > since)
      return move('Progressing', describeOperation(operationState.phase));
    if (conditions.some(({ type }) => type === 'InvalidSpecError' || type === 'UnknownError'))
      return move(
        'Progressing',
        'Application resource has error and cannot sync, updating status to Progressing',
      );
    return current;
  }
  if (current.status === 'Progressing' && isHealthy && isSynced)
    return move(
      'Healthy',
      'Application resource became Healthy, updating status from Progressing to Healthy',
    );
  return current;
}

function describeOperation(phase: string): string {
  const end = 'updating status from Pending to Progressing';
  if (phase === 'Succeeded') return `Application resource completed a sync successfully, ${end}`;
  // A failed sync is repeated by the application controller, if the Application wants that.
  if (phase === 'Failed' || phase === 'Error') return `Application resource completed a sync, ${end}`;
  return `Application resource became Progressing, ${end}`;
}

/**
 * The time of the last change that an Application still waits for, in milliseconds; `undefined` without one. New
 * Applications do not count.
 */
export function lastPendingChange({ status }: ApplicationSet): number | undefined {
  const times = (status?.applicationStatus ?? [])
    .filter((entry) => entry.status === 'Waiting' && PENDING_CHANGES.has(entry.message))
    .map(({ lastTransitionTime }) => timeOf(lastTransitionTime))
    .filter(Number.isFinite);
  return times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) : undefined;
}

/** The Applications that may sync now: all steps until the first one that is not completely healthy. */
export function applicationsToSync(
  appSet: ApplicationSet,
  { steps }: RolloutPlan,
  applications: readonly Application[],
): Set<string> {
  const existing = new Set(applications.map(({ metadata }) => metadata.name));
  const statuses = statusesByName(appSet);
  const result = new Set<string>();
  for (const names of steps) {
    for (const name of names) result.add(name);
    if (!names.every((name) => existing.has(name) && statuses.get(name)?.status === 'Healthy')) break;
  }
  return result;
}

/** Lets as many waiting Applications start as `maxUpdate` of their step allows. Adds problems to the plan. */
export function startWaiting(
  appSet: ApplicationSet,
  allowed: ReadonlySet<string>,
  { stepOf, issues }: RolloutPlan,
  now: string,
  logger: Logger,
): Status[] {
  const steps = rolloutSteps(appSet.spec);
  const statuses = appSet.status?.applicationStatus ?? [];
  // Like the original, Applications without a step count for the first one.
  const indexOf = ({ application }: Status): number => stepOf.get(application) ?? 0;
  const totals = steps.map(() => 0);
  const active = steps.map(() => 0);
  const count = (counts: number[], index: number): void => {
    counts[index] = (counts[index] ?? 0) + 1;
  };
  for (const status of statuses) {
    count(totals, indexOf(status));
    if (status.status === 'Pending' || status.status === 'Progressing') count(active, indexOf(status));
  }
  const limits = steps.map(({ maxUpdate }, index) => maxUpdates(maxUpdate, totals[index] ?? 0));
  return statuses.map((status) => {
    const index = indexOf(status);
    const { limit, problem } = limits[index] ?? { limit: Number.POSITIVE_INFINITY };
    if (problem !== undefined && !issues.maxUpdates.has(index)) {
      logger.warn(
        `AppSet has an invalid maxUpdate value '${problem}', allowing one Application to update at a time in this step`,
      );
      issues.maxUpdates.set(index, problem);
    }
    if (status.status !== 'Waiting' || !allowed.has(status.application) || (active[index] ?? 0) >= limit)
      return status;
    count(active, index);
    logger.info('Progressive sync application changed status', {
      application: status.application,
      'status.status': status.status,
      'new_status.status': 'Pending',
    });
    return {
      ...status,
      lastTransitionTime: now,
      status: 'Pending',
      message:
        'Application moved to Pending status, watching for the Application resource to start Progressing',
    };
  });
}

/** How many Applications of a step may update at the same time; `problem` is a value that makes no sense. */
export function maxUpdates(
  maxUpdate: ApplicationSetRolloutStep['maxUpdate'],
  total: number,
): { limit: number; problem?: string } {
  if (maxUpdate === undefined || maxUpdate === null) return { limit: Number.POSITIVE_INFINITY };
  const problem = String(maxUpdate);
  if (typeof maxUpdate === 'number') return maxUpdate < 0 ? { limit: 1, problem } : { limit: maxUpdate };
  const percent = /^([+-]?\d+)%$/.exec(maxUpdate)?.[1];
  const limit = percent === undefined ? -1 : Math.floor((Number(percent) * total) / 100);
  if (!Number.isSafeInteger(Number(percent)) || limit < 0) return { limit: 1, problem };
  // Every percentage but 0% lets at least one Application go on.
  return { limit: maxUpdate === '0%' ? 0 : Math.max(1, limit) };
}

/** Tells which step the rollout has reached; `undefined` when there is no rollout. */
export function rolloutProgress({ spec, status }: ApplicationSet): NewCondition | undefined {
  if (!isRollingSync(spec)) return undefined;
  const unfinished = new Set(
    status?.applicationStatus?.filter((entry) => entry.status !== 'Healthy').map(({ step }) => step),
  );
  const current = rolloutSteps(spec).findIndex((_, index) => unfinished.has(String(index + 1)));
  return current === -1
    ? {
        type: 'RolloutProgressing',
        status: 'False',
        reason: 'ApplicationSetRolloutComplete',
        message: 'ApplicationSet Rollout has completed',
      }
    : {
        type: 'RolloutProgressing',
        status: 'True',
        reason: 'ApplicationSetModified',
        message: `ApplicationSet is performing rollout of step ${current + 1}`,
      };
}
