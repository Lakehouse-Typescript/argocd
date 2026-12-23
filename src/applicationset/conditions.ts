/** The conditions in the status of an ApplicationSet, and the health that follows from them. */
import type {
  ApplicationSet,
  ApplicationSetCondition,
  ApplicationSetConditionType,
  HealthStatus,
} from '../api/types.ts';
import { compareStrings } from '../json/index.ts';
import { isRollingSync } from './application-set.ts';

/** A condition without the time; that is known when it is stored. */
export type NewCondition = Omit<ApplicationSetCondition, 'lastTransitionTime'>;

/** Reports that something has failed. */
export const errorCondition = (reason: string, message: string): NewCondition => ({
  type: 'ErrorOccurred',
  status: 'True',
  reason,
  message,
});

/** Reports that everything has worked. */
export const SUCCESS: NewCondition = {
  type: 'ResourcesUpToDate',
  status: 'True',
  reason: 'ApplicationSetUpToDate',
  message: 'All applications have been generated successfully',
};

/** What to change in the conditions of an ApplicationSet. */
export interface ConditionUpdate {
  readonly conditions: readonly NewCondition[];
  /** Conditions of these types are replaced, all others stay. */
  readonly replaced: ReadonlySet<ApplicationSetConditionType>;
}

/**
 * Adds what follows from the given conditions: without errors everything is up to date, and the other way round.
 *
 * @param hasParameters The generators have worked.
 */
export function completeConditions(
  { spec }: ApplicationSet,
  given: readonly NewCondition[],
  hasParameters: boolean,
): ConditionUpdate {
  const isRollout = isRollingSync(spec);
  const conditions: NewCondition[] = [];
  const replaced = new Set<ApplicationSetConditionType>(['ParametersGenerated']);
  if (!isRollout) replaced.add('InvalidRolloutConfig').add('RolloutProgressing');
  if (!given.some(({ type }) => type === 'ParametersGenerated')) {
    const error = given.findLast(({ type }) => type === 'ErrorOccurred');
    conditions.push(
      hasParameters
        ? {
            type: 'ParametersGenerated',
            status: 'True',
            reason: 'ParametersGenerated',
            message: 'All parameters have been generated successfully',
          }
        : {
            type: 'ParametersGenerated',
            status: 'False',
            reason: 'ErrorOccurred',
            message: error?.message ?? 'progressive sync',
          },
    );
  }
  for (const condition of given) {
    const { type, status, reason, message } = condition;
    if (!isRollout && (type === 'RolloutProgressing' || type === 'InvalidRolloutConfig')) continue;
    replaced.add(type);
    conditions.push(condition);
    if (status !== 'True') continue;
    if (type === 'ResourcesUpToDate') {
      replaced.add('ErrorOccurred');
      conditions.push({ type: 'ErrorOccurred', status: 'False', reason, message });
    } else if (type === 'ErrorOccurred') {
      replaced.add('ResourcesUpToDate');
      conditions.push({ type: 'ResourcesUpToDate', status: 'False', reason: 'ErrorOccurred', message });
    }
  }
  return { conditions, replaced };
}

const isSame = (a: NewCondition, b: NewCondition): boolean =>
  a.type === b.type && a.status === b.status && a.reason === b.reason && a.message === b.message;

/** The conditions after an update. Those that are the same as before keep their time. */
export function updateConditions(
  current: readonly ApplicationSetCondition[],
  { conditions, replaced }: ConditionUpdate,
  now: string,
): ApplicationSetCondition[] {
  const kept = current
    .filter(({ type }) => !replaced.has(type))
    .map((condition) => ({ ...condition, lastTransitionTime: condition.lastTransitionTime ?? now }));
  const added = conditions.map((condition) => {
    const before = current.find(({ type }) => type === condition.type);
    return before && isSame(before, condition) ? before : { ...condition, lastTransitionTime: now };
  });
  return [...kept, ...added].sort(
    (a, b) =>
      compareStrings(a.type, b.type) ||
      compareStrings(a.status, b.status) ||
      compareStrings(a.reason, b.reason) ||
      compareStrings(a.message, b.message),
  );
}

/** True when nothing but times differs. */
export const sameConditions = (
  a: readonly ApplicationSetCondition[],
  b: readonly ApplicationSetCondition[],
): boolean =>
  a.length === b.length &&
  a.every((condition, index) => {
    const other = b[index];
    return other !== undefined && isSame(condition, other);
  });

/** The health of an ApplicationSet with these conditions. */
export function healthOf(conditions: readonly ApplicationSetCondition[]): HealthStatus {
  if (conditions.length === 0)
    return { status: 'Unknown', message: 'No status conditions found for ApplicationSet' };
  const find = (wanted: ApplicationSetConditionType): ApplicationSetCondition | undefined =>
    conditions.findLast(({ type, status }) => type === wanted && status === 'True');
  const error = find('ErrorOccurred');
  if (error) return { status: 'Degraded', message: error.message };
  const progress = find('RolloutProgressing');
  if (progress) return { status: 'Progressing', message: progress.message };
  const success = find('ResourcesUpToDate');
  if (success) return { status: 'Healthy', message: success.message };
  return { status: 'Unknown', message: 'Waiting for health status to be determined' };
}
