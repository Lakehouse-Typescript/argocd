/** Decides which changes of the cluster are a reason to look at an ApplicationSet. */
import type { Application, ApplicationSet, ApplicationSetGenerator } from '../../api/types.ts';
import type { StoreChange } from '../../application/store.ts';
import { errorMessage } from '../../errors.ts';
import { annotationOf, parseApiVersion } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import { REFRESH_ANNOTATION } from '../application-set.ts';
import { nestedGenerator } from '../generators/index.ts';
import { sameStruct } from '../schema.ts';
import { controllerOf } from './objects.ts';

/**
 * True when a change of an Application may need an answer.
 *
 * @param progressiveSyncs Rollouts go on when the state of an Application changes.
 */
export function isApplicationChangeRelevant(
  before: Application,
  after: Application,
  progressiveSyncs: boolean,
): boolean {
  const [old, now] = [before.metadata, after.metadata];
  if (
    !sameStruct(before.spec, after.spec) ||
    !sameStruct(old.annotations, now.annotations) ||
    !sameStruct(old.labels, now.labels) ||
    !sameStruct(old.finalizers, now.finalizers)
  )
    return true;
  if (!progressiveSyncs) return false;
  const [was, is] = [before.status ?? {}, after.status ?? {}];
  if (was.health?.status !== is.health?.status || was.sync?.status !== is.sync?.status) return true;
  const [ran, runs] = [was.operationState, is.operationState];
  return (
    ran !== undefined &&
    runs !== undefined &&
    (ran.phase !== runs.phase || (ran.startedAt ?? undefined) !== (runs.startedAt ?? undefined))
  );
}

/** True when a change of an ApplicationSet needs an answer. The controller ignores most of what it writes itself. */
export function isAppSetChangeRelevant(
  before: ApplicationSet,
  after: ApplicationSet,
  progressiveSyncs: boolean,
): boolean {
  if (progressiveSyncs && !sameStruct(before.status?.applicationStatus, after.status?.applicationStatus))
    return true;
  const [old, now] = [before.metadata, after.metadata];
  if (
    !sameStruct(before.spec, after.spec) ||
    !sameStruct(old.labels, now.labels) ||
    !sameStruct(old.finalizers, now.finalizers) ||
    old.deletionTimestamp !== now.deletionTimestamp
  )
    return true;
  if (sameStruct(old.annotations, now.annotations)) return false;
  // The controller removes the annotation when it has done the refresh.
  const isRefreshed =
    annotationOf(before, REFRESH_ANNOTATION) !== undefined &&
    annotationOf(after, REFRESH_ANNOTATION) === undefined;
  return !isRefreshed;
}

/** The keys of the ApplicationSets to look at because of a change of an Application. */
export function appSetsToWake(
  { before, after }: StoreChange<Application>,
  progressiveSyncs: boolean,
): Set<string> {
  // The controller has created a new Application itself.
  if (!before || (after && !isApplicationChangeRelevant(before, after, progressiveSyncs))) return new Set();
  const keys = [before, ...(after ? [after] : [])].flatMap((application) => {
    const { apiVersion, kind, name } = controllerOf(application) ?? {};
    const isOwned = kind === 'ApplicationSet' && parseApiVersion(apiVersion ?? '').group === 'argoproj.io';
    return isOwned ? [`${application.metadata.namespace ?? ''}/${name}`] : [];
  });
  return new Set(keys);
}

/** True when the Applications of an ApplicationSet depend on the clusters that Argo CD knows. */
export function dependsOnClusters(appSet: ApplicationSet, logger: Logger): boolean {
  return (appSet.spec.generators ?? []).some((generator) => {
    try {
      return hasClusterGenerator(generator);
    } catch (error) {
      logger.error(
        `Unable to check if ApplicationSet generators have cluster generator: ${errorMessage(error)}`,
      );
      return false;
    }
  });
}

function hasClusterGenerator({ clusters, matrix, merge }: ApplicationSetGenerator): boolean {
  if (clusters) return true;
  const children = [...(matrix?.generators ?? []), ...(merge?.generators ?? [])];
  return children.some((child) => hasClusterGenerator(nestedGenerator(child)));
}
