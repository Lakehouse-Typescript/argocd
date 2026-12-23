/** Facts about ApplicationSets that several parts of the controller need. */
import type {
  ApplicationSet,
  ApplicationSetRolloutStep,
  ApplicationSetSpec,
  ApplicationsSyncPolicy,
} from '../api/types.ts';
import { getArray, isObject, parseJson, sortedKeys } from '../json/index.ts';
import { annotationOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';

/** Asks the controller to look at the sources again without using its cache of revisions. */
export const REFRESH_ANNOTATION = 'argocd.argoproj.io/application-set-refresh';

const LAST_APPLIED_ANNOTATION = 'kubectl.kubernetes.io/last-applied-configuration';

/** True when a webhook or a user has asked for a refresh. */
export const isRefreshRequested = (appSet: ApplicationSet): boolean =>
  annotationOf(appSet, REFRESH_ANNOTATION) !== undefined;

/** What the controller may do with Applications that exist already. */
export interface PolicySettings {
  readonly policy: ApplicationsSyncPolicy;
  /** ApplicationSets can choose a policy of their own. */
  readonly isOverridable: boolean;
}

/** What the controller may do with the Applications of an ApplicationSet besides creating them. */
export function allowedChanges(
  { syncPolicy }: ApplicationSetSpec,
  { policy, isOverridable }: PolicySettings,
): { update: boolean; delete: boolean } {
  const chosen = (isOverridable ? syncPolicy?.applicationsSync : undefined) ?? policy;
  return {
    update: chosen === 'create-update' || chosen === 'sync',
    delete: chosen === 'create-delete' || chosen === 'sync',
  };
}

/** True when the ApplicationSet asks for a rollout in steps, even if it has no steps. */
export const isRollingSync = ({ strategy }: ApplicationSetSpec): boolean =>
  strategy?.type === 'RollingSync' && strategy.rollingSync !== undefined;

/** The steps of the rollout; empty without one. */
export const rolloutSteps = (spec: ApplicationSetSpec): readonly ApplicationSetRolloutStep[] =>
  isRollingSync(spec) ? (spec.strategy?.rollingSync?.steps ?? []) : [];

/** True when the Applications of the last step have to be deleted first. */
export const isDeletionReversed = (spec: ApplicationSetSpec): boolean =>
  rolloutSteps(spec).length > 0 && spec.strategy?.deletionOrder?.toLowerCase() === 'reverse';

/**
 * What is wrong with generators that have no known content, for example because of a typing error; `undefined` if all
 * is well. The API server drops unknown fields, so their names can only be found in what `kubectl apply` has noted.
 */
export function describeInvalidGenerators(appSet: ApplicationSet, logger: Logger): string | undefined {
  const generators = appSet.spec.generators ?? [];
  const invalid = generators.flatMap((generator, index) =>
    Object.keys(generator).length === 0 ? [index] : [],
  );
  if (invalid.length === 0) return undefined;
  const applied = appliedGenerators(appSet, logger);
  const names = new Set(
    invalid.flatMap((index) => {
      const generator = applied[index];
      return isObject(generator) ? sortedKeys(generator).slice(0, 1) : [];
    }),
  );
  const message = `ApplicationSet ${appSet.metadata.name ?? ''} contains unrecognized generators`;
  return names.size === 0 ? message : `${message}: ${[...names].sort().join(', ')}`;
}

function appliedGenerators(appSet: ApplicationSet, logger: Logger): unknown[] {
  try {
    return getArray(parseJson(annotationOf(appSet, LAST_APPLIED_ANNOTATION) ?? ''), 'spec', 'generators');
  } catch {
    logger.warn(`could not unmarshal ${LAST_APPLIED_ANNOTATION}`);
    return [];
  }
}
