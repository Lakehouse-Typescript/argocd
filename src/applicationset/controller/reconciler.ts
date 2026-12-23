/** Brings the Applications of one ApplicationSet to what its generators say. */
import type { Application, ApplicationSet } from '../../api/types.ts';
import { hasFinalizer, qualifiedName, RESOURCES_FINALIZER } from '../../application/index.ts';
import { errorMessage, isArgoError, withContext } from '../../errors.ts';
import { compareStrings } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import {
  allowedChanges,
  describeInvalidGenerators,
  isDeletionReversed,
  isRefreshRequested,
  isRollingSync,
  type PolicySettings,
  REFRESH_ANNOTATION,
  rolloutSteps,
} from '../application-set.ts';
import { errorCondition, SUCCESS } from '../conditions.ts';
import { generateApplications } from '../generate.ts';
import { type GeneratorServices, requeueAfterMs } from '../generators/index.ts';
import { validateApplications } from '../validate.ts';
import { ApplicationWriter } from './applications.ts';
import type { EventRecorder } from './events.ts';
import type { ControllerMetrics } from './metrics.ts';
import type { ControllerObjects } from './objects.ts';
import { ProgressiveSync } from './progressive-sync.ts';
import { lastPendingChange } from './rollout-status.ts';
import { StatusWriter } from './status.ts';

/** Time until the next attempt when an ApplicationSet cannot be worked with. */
const RETRY_MS = 180_000;

/** How the controller works. */
export interface ReconcilerSettings {
  readonly policy: PolicySettings;
  /** Support the strategy `RollingSync`. */
  readonly progressiveSyncs: boolean;
  /** Time that Applications have to notice a change during a rollout before they are refreshed; 0 for none. */
  readonly refreshGracePeriodMs: number;
  /** Annotations and labels that every Application keeps, whatever its ApplicationSet says. */
  readonly preservedAnnotations: readonly string[];
  readonly preservedLabels: readonly string[];
  /** Limits the list of resources in the status of an ApplicationSet; 0 for no limit. */
  readonly maxResourcesStatusCount: number;
  /** Applications of one ApplicationSet to write at the same time. */
  readonly concurrentApplicationUpdates: number;
  /** How often generators look for changes that do not say so themselves. */
  readonly requeueAfterMs: number;
}

/** Options of {@link Reconciler}. */
export interface ReconcilerOptions {
  objects: ControllerObjects;
  services: GeneratorServices;
  events: EventRecorder;
  metrics: ControllerMetrics;
  settings: ReconcilerSettings;
  logger: Logger;
}

/** Works on single ApplicationSets. */
export class Reconciler {
  readonly #options: ReconcilerOptions;
  readonly #status: StatusWriter;
  readonly #applications: ApplicationWriter;
  readonly #rollout: ProgressiveSync;

  constructor(options: ReconcilerOptions) {
    this.#options = options;
    const { objects, metrics, events, services, settings } = options;
    const { preservedAnnotations, preservedLabels, refreshGracePeriodMs } = settings;
    this.#status = new StatusWriter(objects, metrics, settings.maxResourcesStatusCount);
    this.#applications = new ApplicationWriter({
      objects,
      events,
      database: services.database,
      preservedAnnotations,
      preservedLabels,
      concurrentUpdates: settings.concurrentApplicationUpdates,
    });
    this.#rollout = new ProgressiveSync({ objects, metrics, status: this.#status, refreshGracePeriodMs });
  }

  /**
   * Works on an ApplicationSet by `namespace/name`. Throws when something should be tried again soon.
   *
   * @returns Milliseconds until the next look at it is due; 0 when only changes matter.
   */
  async reconcile(key: string, signal: AbortSignal): Promise<number> {
    const { objects, metrics } = this.#options;
    const appSet = objects.applicationSets.get(key);
    if (!appSet) return 0;
    const logger = this.#options.logger.with({ applicationset: key });
    const started = performance.now();
    try {
      if (appSet.metadata.deletionTimestamp) return await this.#delete(appSet, logger, signal);
      const requeueAfter = await this.#update(appSet, logger, signal);
      logger.info('end reconcile', { requeueAfter: `${requeueAfter / 1000}s` });
      return requeueAfter;
    } finally {
      metrics.observeReconcile(appSet, performance.now() - started);
    }
  }

  async #delete(appSet: ApplicationSet, logger: Logger, signal: AbortSignal): Promise<number> {
    const { objects, settings } = this.#options;
    if (!allowedChanges(appSet.spec, settings.policy).delete)
      await this.#applications.release(appSet, signal);
    if (isDeletionReversed(appSet.spec)) {
      const applications = objects.ownedApplications(appSet);
      const requeueAfter = await this.#rollout.deleteInReverse(appSet, applications, logger, signal);
      if (requeueAfter > 0) return requeueAfter;
    }
    if (hasFinalizer(appSet, RESOURCES_FINALIZER)) {
      const kept = appSet.metadata.finalizers?.filter((finalizer) => finalizer !== RESOURCES_FINALIZER);
      await objects.patchMetadata(appSet, { finalizers: kept?.length ? kept : null }, signal);
    }
    return 0;
  }

  async #update(known: ApplicationSet, logger: Logger, signal: AbortSignal): Promise<number> {
    const { objects, services, settings } = this.#options;
    let appSet = known;
    if (
      settings.progressiveSyncs &&
      isDeletionReversed(appSet.spec) &&
      !hasFinalizer(appSet, RESOURCES_FINALIZER)
    ) {
      const finalizers = [...(appSet.metadata.finalizers ?? []), RESOURCES_FINALIZER];
      appSet = await objects.patchMetadata(appSet, { finalizers }, signal);
    }
    const invalid = describeInvalidGenerators(appSet, logger);
    if (invalid !== undefined) logger.warn(invalid);

    const { applications: generated, failure } = await generateApplications({
      ...services,
      appSet,
      logger,
      signal,
    });
    if (failure) {
      logger.error(`unable to generate applications: ${failure.error.message}`);
      await this.#report(appSet, failure.reason, failure.error.message, logger, signal, false);
      return RETRY_MS;
    }
    let problems: Map<string, string>;
    try {
      problems = await validateApplications(generated, appSet, services, signal);
    } catch (error) {
      if (isArgoError(error, 'ABORTED')) throw error;
      logger.error(`error occurred during application validation: ${errorMessage(error)}`);
      await this.#report(appSet, 'ApplicationValidationError', errorMessage(error), logger, signal);
      return RETRY_MS;
    }

    const isRollout = settings.progressiveSyncs && isRollingSync(appSet.spec);
    if (isRollout && rolloutSteps(appSet.spec).length === 0) {
      await this.#report(
        appSet,
        'ApplicationSetRolloutError',
        'No steps defined for rollout',
        logger,
        signal,
      );
      return RETRY_MS;
    }
    let allowed: ReadonlySet<string> = new Set();
    const started = performance.now();
    if (isRollout)
      allowed = await withContext(
        'failed to perform progressive sync reconciliation for application set',
        this.#rollout.advance(appSet, objects.ownedApplications(appSet), generated, logger, signal),
      );
    else if (appSet.status?.applicationStatus?.length)
      appSet = await this.#endRollout(appSet, logger, signal);

    if (problems.size > 0) appSet = await this.#reportProblems(appSet, problems, logger, signal);
    let valid = generated.filter((application) => !problems.has(qualifiedName(application)));
    if (settings.progressiveSyncs && rolloutSteps(appSet.spec).length > 0) {
      if (allowed.size > 0) this.#options.metrics.observeSyncDelay(appSet, performance.now() - started);
      valid = this.#rollout.startSyncs(appSet, allowed, valid, logger);
    }
    await this.#write(appSet, valid, generated, logger, signal);

    const owned = objects.ownedApplications(appSet);
    appSet = await withContext(
      'failed to update resources status for application set',
      this.#status.setResources(appSet, owned, logger, signal),
    );
    if (isRefreshRequested(appSet)) appSet = await this.#endRefresh(appSet, logger, signal);

    const requeueAfter = this.#requeueAfter(appSet);
    if (problems.size > 0) return requeueAfter || RETRY_MS;
    await this.#status.setConditions(appSet, [SUCCESS], true, signal);
    return requeueAfter;
  }

  /** Clears what an earlier rollout has left in the status. */
  async #endRollout(appSet: ApplicationSet, logger: Logger, signal: AbortSignal): Promise<ApplicationSet> {
    const { name = '' } = appSet.metadata;
    logger.info('Removing unnecessary AppStatus entries from ApplicationSet');
    const context = this.#options.settings.progressiveSyncs
      ? `failed to clear previous AppSet application statuses for ${name}`
      : `failed to clear AppSet application statuses when Progressive Sync is disabled for ${name}`;
    return withContext(context, this.#status.setApplicationStatus(appSet, [], signal));
  }

  /** Reports the last of the problems, to keep the status small, and logs all of them. */
  #reportProblems(
    appSet: ApplicationSet,
    problems: ReadonlyMap<string, string>,
    logger: Logger,
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    let last = '';
    for (const [application, problem] of [...problems].sort(([a], [b]) => compareStrings(a, b))) {
      logger.error(`validation error found during application validation: ${problem}`, { application });
      last = problem;
    }
    const message = problems.size > 1 ? `${last} (and ${problems.size - 1} more)` : last;
    return this.#report(appSet, 'ApplicationValidationError', message, logger, signal);
  }

  /** Writes the valid Applications and deletes those that are not generated any more. */
  async #write(
    appSet: ApplicationSet,
    valid: readonly Application[],
    generated: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<void> {
    const writer = this.#applications;
    const can = allowedChanges(appSet.spec, this.#options.settings.policy);
    const attempt = async (reason: string, work: Promise<void>): Promise<void> => {
      try {
        await work;
      } catch (error) {
        if (!isArgoError(error, 'ABORTED'))
          await this.#report(appSet, reason, errorMessage(error), logger, signal);
        throw error;
      }
    };
    const sorted = valid.toSorted((a, b) => compareStrings(a.metadata.name ?? '', b.metadata.name ?? ''));
    if (can.update)
      await attempt('UpdateApplicationError', writer.createOrUpdate(appSet, sorted, logger, signal));
    else await attempt('CreateApplicationError', writer.createMissing(appSet, sorted, logger, signal));
    // Invalid Applications are generated as well and must not be deleted because of a typing error.
    if (can.delete)
      await attempt('DeleteApplicationError', writer.deleteObsolete(appSet, generated, logger, signal));
  }

  async #endRefresh(appSet: ApplicationSet, logger: Logger, signal: AbortSignal): Promise<ApplicationSet> {
    try {
      const annotations = { [REFRESH_ANNOTATION]: null };
      return await this.#options.objects.patchMetadata(appSet, { annotations }, signal);
    } catch (error) {
      if (!isArgoError(error, 'ABORTED')) {
        logger.warn(`error occurred while updating ApplicationSet: ${errorMessage(error)}`);
        await this.#report(appSet, 'RefreshApplicationError', errorMessage(error), logger, signal);
      }
      throw error;
    }
  }

  /** Reports an error in the status. That may fail as well, which must not hide the error. */
  async #report(
    appSet: ApplicationSet,
    reason: string,
    message: string,
    logger: Logger,
    signal: AbortSignal,
    hasParameters = true,
  ): Promise<ApplicationSet> {
    try {
      return await this.#status.setConditions(
        appSet,
        [errorCondition(reason, message)],
        hasParameters,
        signal,
      );
    } catch (error) {
      if (isArgoError(error, 'ABORTED')) throw error;
      logger.warn(`Unable to report an error in the status: ${errorMessage(error)}`);
      return appSet;
    }
  }

  #requeueAfter(appSet: ApplicationSet): number {
    const { settings } = this.#options;
    const { refreshGracePeriodMs, progressiveSyncs } = settings;
    const generators = requeueAfterMs(appSet.spec.generators ?? [], settings.requeueAfterMs);
    if (!progressiveSyncs || refreshGracePeriodMs <= 0 || rolloutSteps(appSet.spec).length === 0)
      return generators;
    const changed = lastPendingChange(appSet);
    if (changed === undefined) return generators;
    const remaining = refreshGracePeriodMs - (Date.now() - changed);
    // When the time is over already, somebody has to look again all the same.
    const wait = remaining > 0 ? remaining : 1000;
    return generators === 0 ? wait : Math.min(generators, wait);
  }
}
