/** Writes the status of ApplicationSets. */
import type {
  Application,
  ApplicationSet,
  ApplicationSetApplicationStatus,
  ResourceStatus,
} from '../../api/types.ts';
import { isArgoError, withContext } from '../../errors.ts';
import { compareStrings, equalJson } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import { formatTimestamp } from '../../settings/time.ts';
import {
  completeConditions,
  healthOf,
  type NewCondition,
  sameConditions,
  updateConditions,
} from '../conditions.ts';
import type { ControllerMetrics } from './metrics.ts';
import type { ControllerObjects } from './objects.ts';

/** The present time as Kubernetes writes it. */
export const timestamp = (): string => formatTimestamp(new Date());

/** Writes parts of the status. All methods return the ApplicationSet as it is afterwards. */
export class StatusWriter {
  readonly #objects: ControllerObjects;
  readonly #metrics: ControllerMetrics;
  readonly #maxResources: number;

  /** @param maxResources Limits the list of resources in the status; 0 for no limit. */
  constructor(objects: ControllerObjects, metrics: ControllerMetrics, maxResources: number) {
    this.#objects = objects;
    this.#metrics = metrics;
    this.#maxResources = maxResources;
  }

  /**
   * Reports conditions together with those that follow from them.
   *
   * @param hasParameters The generators have worked.
   */
  async setConditions(
    appSet: ApplicationSet,
    given: readonly NewCondition[],
    hasParameters: boolean,
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    const update = completeConditions(appSet, given, hasParameters);
    const before = appSet.status?.conditions ?? [];
    if (sameConditions(updateConditions(before, update, timestamp()), before)) return appSet;
    try {
      return await withContext(
        'unable to set application set condition',
        this.#objects.updateStatus(
          appSet,
          (status) => {
            const conditions = updateConditions(status.conditions ?? [], update, timestamp());
            return { ...status, conditions, health: healthOf(conditions) };
          },
          signal,
        ),
      );
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return appSet;
      throw error;
    }
  }

  /** Stores how far the Applications of a rollout have come. */
  async setApplicationStatus(
    appSet: ApplicationSet,
    statuses: readonly ApplicationSetApplicationStatus[],
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    let changed = appSet;
    if (!sameStatuses(appSet.status?.applicationStatus ?? [], statuses)) {
      const applicationStatus = statuses.toSorted((a, b) => compareStrings(a.application, b.application));
      changed = await withContext(
        'unable to set application set status',
        this.#objects.updateStatus(appSet, (status) => ({ ...status, applicationStatus }), signal),
      );
    }
    this.#metrics.setRolloutStatus(changed);
    return changed;
  }

  /** Lists the Applications in the status. */
  async setResources(
    appSet: ApplicationSet,
    applications: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    const all = applications.map(describeApplication).sort((a, b) => compareStrings(a.name, b.name));
    const isTooLong = this.#maxResources > 0 && all.length > this.#maxResources;
    if (isTooLong)
      logger.warn(
        `Truncating ApplicationSet ${appSet.metadata.name ?? ''} resource status from ${all.length} to max allowed ${this.#maxResources} entries`,
      );
    const resources = isTooLong ? all.slice(0, this.#maxResources) : all;
    return withContext(
      'unable to set application set status',
      this.#objects.updateStatus(
        appSet,
        ({ resources: _resources, resourcesCount: _count, ...status }) => ({
          ...status,
          ...(all.length > 0 && { resources, resourcesCount: all.length }),
        }),
        signal,
      ),
    );
  }
}

/** True when nothing but revisions differs. Those only change together with something else. */
function sameStatuses(
  before: readonly ApplicationSetApplicationStatus[],
  after: readonly ApplicationSetApplicationStatus[],
): boolean {
  const known = new Map(before.map((status) => [status.application, status]));
  return (
    before.length === after.length &&
    after.every((status) => {
      const old = known.get(status.application);
      return (
        old !== undefined &&
        old.status === status.status &&
        old.step === status.step &&
        old.message === status.message &&
        old.lastTransitionTime === status.lastTransitionTime &&
        // The original has nanoseconds here, so that its times differ whenever the revisions do.
        equalJson(old.targetRevisions ?? [], status.targetRevisions ?? [])
      );
    })
  );
}

function describeApplication({ metadata, status }: Application): ResourceStatus & { name: string } {
  const { name = '', namespace } = metadata;
  const { sync, health } = status ?? {};
  return {
    group: 'argoproj.io',
    version: 'v1alpha1',
    kind: 'Application',
    ...(namespace && { namespace }),
    name,
    ...(sync?.status && { status: sync.status }),
    health: { ...(health?.status && { status: health.status }) },
  };
}
