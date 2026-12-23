/** Rolls out changes step by step: the strategy `RollingSync`. */
import type { Application, ApplicationSet, Operation } from '../../api/types.ts';
import {
  hasMultipleSources,
  REFRESH_ANNOTATION,
  REFRESH_TIME_ANNOTATION,
  requestedRefresh,
} from '../../application/index.ts';
import { ArgoError, isArgoError, withContext, wrapError } from '../../errors.ts';
import { annotationOf } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import { rolloutSteps } from '../application-set.ts';
import type { NewCondition } from '../conditions.ts';
import { createComparison } from './ignore-differences.ts';
import type { ControllerMetrics } from './metrics.ts';
import type { ControllerObjects } from './objects.ts';
import { describeIssues, planRollout } from './rollout-plan.ts';
import {
  applicationsToSync,
  lastPendingChange,
  nextStatuses,
  rolloutProgress,
  startWaiting,
  statusesByName,
  withoutAutoSync,
} from './rollout-status.ts';
import { type StatusWriter, timestamp } from './status.ts';

/** Time until the next look at Applications that are being deleted one step after the other. */
const DELETION_REQUEUE_MS = 10_000;

/** An Application that takes longer to go away may have been gone for a while without our knowledge. */
const STALE_AFTER_MS = 120_000;

/** Options of {@link ProgressiveSync}. */
export interface ProgressiveSyncOptions {
  objects: ControllerObjects;
  status: StatusWriter;
  metrics: ControllerMetrics;
  /** Time to wait for the application controller before it is asked to look at an Application; 0 for none. */
  refreshGracePeriodMs: number;
}

/** Follows the rollouts of ApplicationSets. */
export class ProgressiveSync {
  readonly #options: ProgressiveSyncOptions;

  constructor(options: ProgressiveSyncOptions) {
    this.#options = options;
  }

  /**
   * Stores how far the Applications have come and decides which of them may sync. The caller keeps working with the
   * ApplicationSet it has: the new statuses count from its next look at the ApplicationSet on.
   */
  async advance(
    appSet: ApplicationSet,
    applications: readonly Application[],
    generated: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<ReadonlySet<string>> {
    const { status } = this.#options;
    const plan = planRollout(appSet, generated, logger);
    const comparison = createComparison(appSet.spec.ignoreApplicationDifferences, logger);
    const state = { applications, generated, plan, comparison, logger };
    const context = 'failed to set AppSet application statuses';
    let current = await withContext(
      `failed to update applicationset app status: ${context}`,
      status.setApplicationStatus(appSet, nextStatuses(appSet, state, timestamp()), signal),
    );
    // Applications cannot be newer than a change that was only noticed just now.
    const since = lastPendingChange(appSet) ?? lastPendingChange(current);
    const areCurrent = await withContext(
      'failed to ensure applications reconciled',
      this.#areReconciled(current, applications, since, logger, signal),
    );
    if (!areCurrent) return new Set();
    for (const [index, names] of plan.steps.entries())
      logger.info(`step ${index + 1}: ${names.length} applications`);
    const allowed = applicationsToSync(current, plan, applications);
    const started = startWaiting(current, allowed, plan, timestamp(), logger);
    current = await withContext(
      'failed to update applicationset application status progress: failed to set AppSet app status',
      status.setApplicationStatus(current, started, signal),
    );
    const progress = rolloutProgress(current);
    const conditions: NewCondition[] = progress ? [describeIssues(plan.issues), progress] : [];
    try {
      await status.setConditions(current, conditions, true, signal);
    } catch (error) {
      if (isArgoError(error, 'ABORTED')) throw error;
      logger.warn('Unable to report the progress of the rollout', { error: String(error) });
    }
    return allowed;
  }

  /** True when the application controller has seen all Applications since a change. Otherwise asks it to. */
  async #areReconciled(
    appSet: ApplicationSet,
    applications: readonly Application[],
    since: number | undefined,
    logger: Logger,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (since === undefined) return true;
    const { refreshGracePeriodMs, objects, metrics } = this.#options;
    if (Date.now() - since < refreshGracePeriodMs) {
      logger.info('Within grace period, waiting for reconciliation');
      return false;
    }
    const outdated = applications.filter(
      ({ status }) => !status?.reconciledAt || Date.parse(status.reconciledAt) < since,
    );
    if (outdated.length === 0) return true;
    for (const application of outdated) {
      if (requestedRefresh(application) || annotationOf(application, REFRESH_ANNOTATION)) continue;
      const annotations = {
        [REFRESH_ANNOTATION]: 'normal',
        [REFRESH_TIME_ANNOTATION]: new Date().toISOString(),
      };
      const name = application.metadata.name ?? '';
      await withContext(
        `failed to add refresh annotations: error adding refresh annotation to app ${name}: error patching annotations in application "${name}"`,
        objects.patchApplication(application, { metadata: { annotations } }, signal),
      );
      metrics.countRefresh(appSet);
      logger.debug('Added refresh annotation to Application', { application: name });
    }
    return false;
  }

  /** Prepares generated Applications for a rollout: they no longer sync on their own, and those that may do so now. */
  startSyncs(
    appSet: ApplicationSet,
    allowed: ReadonlySet<string>,
    generated: readonly Application[],
    logger: Logger,
  ): Application[] {
    const statuses = statusesByName(appSet);
    return generated.map((application) => {
      const { name = '' } = application.metadata;
      const controlled = withoutAutoSync(application);
      const status = statuses.get(name);
      if (status?.status !== 'Pending' || !allowed.has(name)) return controlled;
      this.#options.metrics.countSync(appSet, status.step);
      logger.info(`triggering sync for application: ${name}`);
      const { automated } = application.spec.syncPolicy ?? {};
      const canPrune = automated !== undefined && automated.enabled !== false && automated.prune === true;
      return {
        ...controlled,
        operation: syncOperation(controlled, canPrune, status.targetRevisions ?? []),
      };
    });
  }

  /**
   * Deletes the Applications of an ApplicationSet that is being deleted, the last step first.
   *
   * @returns Milliseconds until the next look is due; 0 when all Applications are gone.
   */
  async deleteInReverse(
    appSet: ApplicationSet,
    applications: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<number> {
    const { stepOf } = planRollout(appSet, applications, logger);
    const stepCount = rolloutSteps(appSet.spec).length;
    const position = (application: Application): number =>
      stepCount - (stepOf.get(application.metadata.name ?? '') ?? 0);
    const ordered = applications
      .filter(({ metadata }) => stepOf.has(metadata.name ?? ''))
      .sort((a, b) => position(a) - position(b));
    for (const application of ordered) {
      const { name = '', deletionTimestamp } = application.metadata;
      if (!deletionTimestamp) {
        if (await this.#options.objects.deleteApplication(application, signal)) return DELETION_REQUEUE_MS;
      } else {
        if (Date.now() - Date.parse(deletionTimestamp) <= STALE_AFTER_MS) return DELETION_REQUEUE_MS;
        await this.#forgetDeleted(application, signal);
      }
      logger.info(`application ${name} successfully deleted`);
    }
    logger.info(`completed reverse deletion for ApplicationSet ${appSet.metadata.name ?? ''}`);
    return 0;
  }

  /** Makes sure that an Application which seems to be stuck is really there. */
  async #forgetDeleted(application: Application, signal: AbortSignal): Promise<void> {
    const { objects } = this.#options;
    const { name = '', namespace = '' } = application.metadata;
    try {
      await objects.liveReader.get('Application', namespace, name, signal);
    } catch (error) {
      if (!isArgoError(error, 'NOT_FOUND')) {
        const problem = 'has not been deleted in over 2m0s and could not be verified against the API server';
        throw wrapError(`application ${name} ${problem}`, error);
      }
      // The event about its end has been lost.
      objects.applications.evict(application);
      return;
    }
    throw new ArgoError('TIMEOUT', 'application has not been deleted in over 2 minutes');
  }
}

/** The operation that brings an Application to the revisions its step was started with. */
function syncOperation({ spec }: Application, prune: boolean, revisions: string[]): Operation {
  const { syncPolicy } = spec;
  const [revision] = revisions;
  return {
    initiatedBy: { username: 'applicationset-controller', automated: true },
    info: [
      {
        name: 'Reason',
        value: 'ApplicationSet RollingSync triggered a sync of this Application resource',
      },
    ],
    retry: syncPolicy?.retry ?? { limit: 5 },
    sync: {
      ...(hasMultipleSources(spec) ? { revisions } : revision && { revision }),
      ...(syncPolicy?.syncOptions && { syncOptions: syncPolicy.syncOptions }),
      ...(syncPolicy && prune && { prune }),
    },
  };
}
