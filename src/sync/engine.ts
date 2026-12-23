/**
 * Runs a sync: applies the wanted objects phase by phase and wave by wave, waits for health and hooks, and prunes.
 *
 * The engine keeps no state between steps other than the results of the resources, which the caller stores. Each
 * {@link SyncOperation.step} looks at the cluster state it was given, does what can be done now and returns.
 */
import type { HealthStatusCode, OperationPhase, ResultCode, SyncPhase } from '../api/types.ts';
import { mapConcurrent, retry, sleep } from '../async.ts';
import { ArgoError, errorMessage, isArgoError, wrapError } from '../errors.ts';
import { type HealthOverride, type HealthStatus, resourceHealth } from '../health/index.ts';
import { compareStrings, getArray, getString } from '../json/index.ts';
import { imagesOf } from '../kube/images.ts';
import {
  gvkOf,
  isCrd,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  type ObjectMeta,
  type ResourceKey,
  resourceKeyOf,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { HOOK_FINALIZER, hasSyncOption, isHook, syncOptionValue, syncPhases } from './annotations.ts';
import type { ReconciledResource, Reconciliation } from './reconcile.ts';
import { isCompleted, kindDefined, SyncTask, sortTasks } from './task.ts';
import type {
  ApiResource,
  DryRun,
  PropagationPolicy,
  ResourceSyncResult,
  SyncCluster,
  SyncState,
} from './types.ts';

/** Settings of a sync. */
export interface SyncOperationOptions {
  cluster: SyncCluster;
  /** Wanted and live objects, from {@link reconcile}. */
  resources: Reconciliation;
  /** Revision that is synced; part of the names of generated hooks. */
  revision: string;
  /** Namespace of the application, used for targets that name none. */
  namespace: string;
  /** Results of the steps so far; a new sync starts without. */
  state?: SyncState;
  /** Start of the operation, also part of the names of generated hooks. */
  startedAt?: Date;
  /** Check what would happen without changing the cluster. */
  dryRun?: boolean;
  /** Delete live objects that are no longer wanted. */
  prune?: boolean;
  /** Prune after everything else is applied and healthy. */
  pruneLast?: boolean;
  /** True once a person confirmed the deletion of objects that ask for it. */
  pruneConfirmed?: boolean;
  /** Value of the `Prune` option for objects that have none themselves. */
  defaultPruneOption?: string;
  propagationPolicy?: PropagationPolicy;
  force?: boolean;
  replace?: boolean;
  /** Check objects against the schema of the cluster; on by default. */
  validate?: boolean;
  serverSideApply?: boolean;
  /** Field manager of server-side applies; `argocd-controller` by default. */
  manager?: string;
  /** Client-side manager whose fields server-side applies take over, or `false` to leave them alone. */
  migrateFrom?: string | false;
  skipHooks?: boolean;
  skipDryRunOnMissingResource?: boolean;
  /** Limits the sync to some resources; hooks always run. */
  filter?: (key: ResourceKey, resource: ReconciledResource) => boolean;
  /** Whether each resource differs, by {@link keyText}. When given, unchanged resources are not applied. */
  modified?: ReadonlyMap<string, boolean>;
  healthOverride?: HealthOverride | undefined;
  /** Throws when the project does not permit the object. */
  checkPermission?: (object: KubernetesObject, resource: ApiResource) => void | Promise<void>;
  /**
   * Creates the application's namespace when it is missing. Receives the namespace to create and the live one, and
   * returns the namespace to apply, or `undefined` to leave it alone.
   */
  prepareNamespace?: (
    namespace: KubernetesObject,
    live: KubernetesObject | undefined,
  ) => KubernetesObject | undefined;
  /** Called after each applied wave; an error ends the sync. */
  onWave?: (phase: SyncPhase, wave: number, isLast: boolean) => void | Promise<void>;
  logger?: Logger;
}

/** Outcome of running a group of tasks. `pending` means that deletions or confirmations have to be waited for. */
type Outcome = 'successful' | 'pending' | 'failed';

const NAMESPACE = 'Namespace';
/** Field manager of the original's server-side applies. */
const DEFAULT_MANAGER = 'argocd-controller';
/** Manager of `kubectl apply`, which the original uses for client-side applies too. */
const CLIENT_SIDE_MANAGER = 'kubectl-client-side-apply';
const CRD_READY_TIMEOUT_MS = 3000;
const CRD_POLL_INTERVAL_MS = 100;
/** Requests in flight per sync. The client limits the rate as well. */
const MAX_CONCURRENCY = 50;
const RETRY = { attempts: 5, delayMs: 10 };

/** A running sync of one application. */
export class SyncOperation {
  readonly #options: SyncOperationOptions;
  readonly #cluster: SyncCluster;
  readonly #log: Logger;
  readonly #startedAt: Date;
  readonly #results = new Map<string, ResourceSyncResult>();
  /** Keys of hooks whose finalizer this step has already dealt with. */
  readonly #released = new Set<string>();
  #phase: OperationPhase | '';
  #message: string;

  constructor(options: SyncOperationOptions) {
    this.#options = options;
    this.#cluster = options.cluster;
    this.#log = options.logger ?? silentLogger;
    this.#startedAt = options.startedAt ?? new Date();
    this.#phase = options.state?.phase ?? '';
    this.#message = options.state?.message ?? '';
    for (const result of options.state?.results ?? []) {
      this.#results.set(`${keyText(result.key)}:${result.syncPhase}`, { ...result });
    }
  }

  /** The progress so far. */
  get state(): SyncState {
    const results = [...this.#results.values()].sort((a, b) => a.order - b.order);
    return { phase: this.#phase, message: this.#message, results: results.map((result) => ({ ...result })) };
  }

  /** Does the next step of the sync. Call it again after changes in the cluster until the state is completed. */
  async step(signal?: AbortSignal): Promise<void> {
    const { tasks, isValid } = await this.#createTasks(signal);
    if (!isValid) {
      this.#setPhase('Failed', this.#invalidMessage());
      return;
    }
    if (this.#results.size === 0 && !(await this.#dryRun(tasks, signal))) return;

    this.#updateRunning(tasks);
    if (await this.#waitForRunning(tasks, signal)) return;

    const deleting = tasks.filter(
      (task) => task.status === 'Pruned' && getString(task.live, 'metadata', 'deletionTimestamp') !== '',
    );
    if (deleting.length > 0) {
      this.#setWaiting(deleting, true);
      return;
    }
    for (const task of tasks) if (task.isHook && task.isCompleted) await this.#releaseHook(task, signal);
    await this.#runNextWave(tasks, signal);
  }

  /** Ends the sync early: deletes the hooks that still run and marks the sync as failed. */
  async terminate(signal?: AbortSignal): Promise<void> {
    const { tasks } = await this.#createTasks(signal);
    const hooks = tasks.filter((task) => task.isHook);
    for (const task of hooks) if (task.isCompleted) await this.#releaseHook(task, signal);
    if (await this.#stopHooks(hooks, signal)) this.#setPhase('Failed', 'Operation terminated');
    else this.#setPhase('Error', 'Operation termination had errors');
  }

  // --- Steps ---------------------------------------------------------------------------------------------------

  /** Errors found before anything ran, so that the message names the cause, such as an unreachable cluster. */
  #invalidMessage(): string {
    const messages = [...this.#results.values()]
      .filter((result) => result.status === 'SyncFailed' && result.message !== '')
      .map((result) => result.message);
    const text = 'one or more synchronization tasks are not valid';
    const causes = [...new Set(messages)].sort(compareStrings).join('; ');
    return causes === '' ? text : `${text}: ${causes}`;
  }

  /** Checks all objects before the first change. Returns false when the sync ended. */
  async #dryRun(tasks: readonly SyncTask[], signal?: AbortSignal): Promise<boolean> {
    let checked = tasks;
    // Checks fail while the namespace is missing, so it is created first.
    const namespaceTask = tasks.find((task) => !task.live && this.#isOwnNamespace(task.target));
    if (namespaceTask !== undefined) {
      if ((await this.#run([namespaceTask], false, signal)) === 'failed') {
        await this.#runFailurePhase([], [namespaceTask], 'the namespace failed to apply', signal);
        return false;
      }
      checked = tasks.filter((task) => task !== namespaceTask);
    }
    if ((await this.#run(this.#withoutUnmodified(checked), true, signal)) === 'failed') {
      this.#setPhase('Failed', 'one or more objects failed to apply (dry run)');
      return false;
    }
    return true;
  }

  /** Updates the state of tasks that wait for their resource. */
  #updateRunning(tasks: readonly SyncTask[]): void {
    for (const task of tasks) {
      if (!task.isRunning || task.live === undefined) continue;
      if (task.isHook) {
        const { state, message, failed } = this.#hookState(task.live);
        this.#setResult(
          task,
          task.status,
          state || 'Error',
          failed ? `failed to get resource health: ${message}` : message,
        );
        continue;
      }
      let health: HealthStatus | undefined;
      try {
        health = resourceHealth(task.live, this.#options.healthOverride);
      } catch {
        // The check may work again at the next step.
        continue;
      }
      if (health === undefined) this.#setResult(task, task.status, 'Succeeded', task.message);
      else if (health.status === 'Healthy') this.#setResult(task, task.status, 'Succeeded', health.message);
      else if (health.status === 'Degraded') this.#setResult(task, task.status, 'Failed', health.message);
    }
  }

  /** Returns true when hooks, or resources of a sync with several waves, are still in progress. */
  async #waitForRunning(tasks: readonly SyncTask[], signal?: AbortSignal): Promise<boolean> {
    const [first, last] = [tasks[0], tasks.at(-1)];
    const hasSteps = first !== undefined && (first.wave !== last?.wave || first.phase !== last.phase);
    const running = tasks.filter((task) => task.isRunning && (hasSteps || task.isHook));
    if (running.length === 0) return false;

    // A resource that is gone never becomes healthy.
    for (const task of running) {
      if (task.live !== undefined) continue;
      try {
        await this.#get(task, signal);
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) {
          const message = `Resource ${task.title} is missing, it might have been deleted`;
          this.#setResult(task, 'SyncFailed', 'Error', message);
        } else {
          this.#setResult(task, task.status, 'Error', `Failed to get live resource ${errorMessage(error)}`);
        }
      }
    }
    this.#setWaiting(running, false);
    return true;
  }

  /** Applies the next wave of pending tasks, or ends the sync. Nothing runs at this point. */
  async #runNextWave(all: readonly SyncTask[], signal?: AbortSignal): Promise<void> {
    const failureHooks = all.filter((task) => task.phase === 'SyncFail');
    const tasks = all.filter((task) => task.phase !== 'SyncFail');
    const deletable = all.filter((task) => !task.isRunning);
    const deletedOnSuccess = deletable.filter((task) => task.isDeletedOn('HookSucceeded'));
    const deletedOnFailure = deletable.filter((task) => task.isDeletedOn('HookFailed'));

    if (tasks.some((task) => task.isCompleted && task.state !== 'Succeeded')) {
      await this.#deleteHooks(deletedOnFailure, signal);
      const message = 'one or more synchronization tasks completed unsuccessfully';
      await this.#runFailurePhase(failureHooks, tasks.filter(isSyncFailed), message, signal);
      return;
    }
    const pending = this.#withoutUnmodified(tasks.filter((task) => task.isPending));
    const [first, last] = [pending[0], pending.at(-1)];
    if (first === undefined || last === undefined) {
      await this.#deleteHooks(deletedOnSuccess, signal);
      this.#setPhase('Succeeded', 'successfully synced (no more tasks)');
      return;
    }

    const { phase, wave } = first;
    const current = pending.filter((task) => task.phase === phase && task.wave === wave);
    this.#setPhase('Running', 'one or more tasks are running');
    const outcome = await this.#run(current, false, signal);

    if (outcome !== 'failed') {
      try {
        await this.#options.onWave?.(phase, wave, phase === last.phase && wave === last.wave);
      } catch (error) {
        // Not the fault of a resource, so the hooks for failed syncs do not run.
        await this.#stopHooks(
          current.filter((task) => task.isHook),
          signal,
        );
        this.#setPhase('Error', `SyncWaveHook failed: ${errorMessage(error)}`);
        return;
      }
    }
    if (outcome === 'failed') {
      await this.#endFailedWave(current, failureHooks, deletedOnFailure, signal);
    } else if (outcome === 'pending') {
      const waiting = current.filter((task) => task.isDeletedFirst || (task.isPrune && task.isPending));
      this.#setWaiting(waiting, true);
    } else if (current.length === pending.length && !current.some((task) => task.isHook)) {
      // Nothing waits for the last resources: a plain sync succeeds like `kubectl apply`, whatever becomes of them.
      await this.#deleteHooks(deletedOnSuccess, signal);
      this.#setPhase('Succeeded', 'successfully synced (all tasks run)');
    } else {
      this.#setWaiting(current, false);
    }
  }

  async #endFailedWave(
    wave: readonly SyncTask[],
    failureHooks: readonly SyncTask[],
    deletedOnFailure: readonly SyncTask[],
    signal?: AbortSignal,
  ): Promise<void> {
    const failed = wave.filter(isSyncFailed);
    const running = wave.filter((task) => task.isRunning);
    const message = 'one or more objects failed to apply';
    if (running.length === 0) {
      const ended = await this.#runFailurePhase(failureHooks, failed, message, signal);
      if (ended) await this.#deleteHooks(deletedOnFailure, signal);
      return;
    }
    // The sync only ends after everything that already runs.
    const hasStarted =
      failureHooks.length > 0 && !(await this.#runFailurePhase(failureHooks, failed, message, signal));
    this.#setWaiting(hasStarted ? [...running, ...failureHooks] : running, false);
  }

  /** Runs the hooks for failed syncs. Returns true when there is nothing left to run and the sync has failed. */
  async #runFailurePhase(
    hooks: readonly SyncTask[],
    failed: readonly SyncTask[],
    message: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (hooks.every((task) => task.isCompleted)) {
      const failedHooks = hooks.filter(isSyncFailed);
      const hookMessage = withReasons('one or more SyncFail hooks failed', failedHooks);
      const text = withReasons(message, failed);
      this.#setPhase('Failed', failedHooks.length > 0 ? `${text}\n${hookMessage}` : text);
      return true;
    }
    const pending = hooks.filter((task) => !task.isCompleted && !task.isRunning);
    await this.#run(pending, false, signal);
    this.#setWaiting(pending, false);
    return false;
  }

  // --- Creating tasks --------------------------------------------------------------------------------------------

  async #createTasks(signal?: AbortSignal): Promise<{ tasks: SyncTask[]; isValid: boolean }> {
    let tasks = [...this.#resourceTasks(), ...this.#hookTasks()];
    for (const task of tasks) {
      // Set even for cluster-wide kinds, so that nothing can end up in another namespace by accident.
      if (task.target !== undefined && namespaceOf(task.target) === '') {
        task.target = withMetadata(task.target, { namespace: this.#options.namespace });
      }
    }
    if (this.#options.prepareNamespace !== undefined && this.#options.namespace !== '') {
      tasks = [...tasks, ...(await this.#namespaceTask(signal))];
    }
    for (const task of tasks) task.live ??= this.#findLive(task.target);
    const isValid = await this.#checkPermissions(tasks, signal);
    this.#assignPruneWaves(tasks);
    const sorted = sortTasks(tasks);
    for (const task of sorted) {
      const result = this.#results.get(task.resultKey);
      if (result === undefined) continue;
      task.status = result.status;
      task.state = result.hookPhase;
      task.message = result.message;
    }
    return { tasks: sorted, isValid };
  }

  #resourceTasks(): SyncTask[] {
    const { resources, filter } = this.#options;
    // A resource that is given twice counts once, with its last manifest.
    const byKey = new Map(
      resources.resources.map((resource) => [
        keyText(resourceKeyOf(resource.live ?? resource.target)),
        resource,
      ]),
    );
    return [...byKey.values()].flatMap((resource) => {
      const object = resource.target ?? resource.live;
      const key = resourceKeyOf(resource.live ?? resource.target);
      if (isHook(object) || filter?.(key, resource) === false) return [];
      return syncPhases(object).map((phase) => new SyncTask(phase, resource));
    });
  }

  #hookTasks(): SyncTask[] {
    if (this.#options.skipHooks) return [];
    return this.#options.resources.hooks.flatMap((hook) =>
      syncPhases(hook).map((phase) => new SyncTask(phase, { target: this.#prepareHook(hook, phase) })),
    );
  }

  /** Names a hook that leaves its name to the cluster, so that later steps find it again, and adds the finalizer. */
  #prepareHook(hook: KubernetesObject, phase: SyncPhase): KubernetesObject {
    const metadata: ObjectMeta = {};
    if (nameOf(hook) === '') {
      const { revision } = this.#options;
      const shortRevision = revision.length >= 8 ? revision.slice(0, 7) : revision;
      const seconds = Math.floor(this.#startedAt.getTime() / 1000);
      const suffix = `${shortRevision}-${phase}-${seconds}`.toLowerCase();
      metadata.name = `${getString(hook, 'metadata', 'generateName')}${suffix}`;
    }
    const finalizers = finalizersOf(hook);
    if (!finalizers.includes(HOOK_FINALIZER)) metadata.finalizers = [...finalizers, HOOK_FINALIZER];
    return withMetadata(hook, metadata);
  }

  #isOwnNamespace(object: KubernetesObject | undefined): boolean {
    const { group, kind } = gvkOf(object);
    return group === '' && kind === NAMESPACE && nameOf(object) === this.#options.namespace;
  }

  /** The task that creates or updates the application's namespace, unless the application contains it itself. */
  async #namespaceTask(signal?: AbortSignal): Promise<SyncTask[]> {
    const { resources, namespace, prepareNamespace } = this.#options;
    if (resources.resources.some(({ target }) => this.#isOwnNamespace(target))) return [];
    const wanted = { apiVersion: 'v1', kind: NAMESPACE, metadata: { name: namespace }, spec: {}, status: {} };
    let action = 'namespace auto creation failed';
    try {
      const live = await this.#cluster.get(gvkOf(wanted), namespace, '', signal).catch((error: unknown) => {
        if (isArgoError(error, 'NOT_FOUND')) return undefined;
        throw error;
      });
      action = 'namespaceModifier error';
      const target = prepareNamespace?.(wanted, live);
      return target === undefined ? [] : [new SyncTask('PreSync', { target, ...(live && { live }) })];
    } catch (error) {
      const task = new SyncTask('PreSync', { target: wanted });
      this.#setResult(task, 'SyncFailed', 'Error', `${action}: ${errorMessage(error)}`);
      return [task];
    }
  }

  /** Finds the live object of a target, whose namespace means nothing when its kind is cluster-wide. */
  #findLive(target: KubernetesObject | undefined): KubernetesObject | undefined {
    if (target === undefined) return undefined;
    const key = resourceKeyOf(target);
    return this.#liveObjects.get(keyText({ ...key, namespace: '' })) ?? this.#liveObjects.get(keyText(key));
  }

  get #liveObjects(): Map<string, KubernetesObject> {
    this.#liveByKey ??= new Map(
      this.#options.resources.resources.flatMap(({ live }) =>
        live === undefined ? [] : [[keyText(resourceKeyOf(live)), live]],
      ),
    );
    return this.#liveByKey;
  }
  #liveByKey: Map<string, KubernetesObject> | undefined;

  /** Checks that the cluster knows every kind and that the project permits every object. */
  async #checkPermissions(tasks: readonly SyncTask[], signal?: AbortSignal): Promise<boolean> {
    const served = new Map<string, Promise<ApiResource>>();
    const lookup = (task: SyncTask): Promise<ApiResource> => {
      const { gvk } = task;
      const key = `${gvk.group}/${gvk.version}/${gvk.kind}`;
      const known = served.get(key);
      if (known !== undefined) return known;
      const isRetryable = (error: unknown): boolean => isArgoError(error, 'UNAUTHENTICATED');
      const found = retry(() => this.#cluster.apiResource(gvk, 'get', signal), {
        ...RETRY,
        isRetryable,
        signal,
      });
      served.set(key, found);
      return found;
    };
    let isValid = true;
    for (const task of tasks) {
      try {
        const resource = await lookup(task).catch((error: unknown) => {
          if (!isArgoError(error, 'NOT_FOUND') || !this.#mayBeUnknown(task)) throw error;
          return undefined;
        });
        if (resource === undefined) task.skipDryRun = true;
        else await this.#options.checkPermission?.(task.object, resource);
      } catch (error) {
        this.#setResult(task, 'SyncFailed', '', errorMessage(error));
        isValid = false;
      }
    }
    return isValid;
  }

  /** True when the kind may be missing in the cluster for now, for example because this sync creates its CRD. */
  #mayBeUnknown(task: SyncTask): boolean {
    if (this.#options.skipDryRunOnMissingResource) return true;
    if (hasSyncOption(task.target, 'SkipDryRunOnMissingResource=true')) return true;
    const { resources, hooks } = this.#options.resources;
    const { group, kind } = task.gvk;
    return [...hooks, ...resources.map(({ target }) => target)].some(
      (target) => target !== undefined && kindDefined(target) === `${group}/${kind}`,
    );
  }

  /** Prunes in the reverse order of creation: swaps the waves of the tasks that prune, first with last and so on. */
  #assignPruneWaves(tasks: readonly SyncTask[]): void {
    const pruning = tasks.filter((task) => task.isPrune);
    const waves = [...new Set(pruning.map((task) => task.wave))].sort((a, b) => a - b);
    for (const task of pruning) task.waveOverride = waves[waves.length - 1 - waves.indexOf(task.wave)];

    let lastWave = 0;
    for (const task of tasks) if (task.phase === 'Sync') lastWave = Math.max(lastWave, task.wave);
    for (const task of pruning) {
      if (this.#options.pruneLast || hasSyncOption(task.live, 'PruneLast=true'))
        task.waveOverride = lastWave + 1;
    }
  }

  /** Leaves out resources that do not differ, if the sync is limited to those that do. */
  #withoutUnmodified(tasks: readonly SyncTask[]): SyncTask[] {
    const { modified } = this.#options;
    return tasks.filter(
      (task) => task.isHook || !task.target || !task.live || modified?.get(task.liveKey) !== false,
    );
  }

  // --- Running tasks ---------------------------------------------------------------------------------------------

  /** Prunes, deletes old hooks and applies, in this order, and stops at the first of them that fails or has to wait. */
  async #run(tasks: readonly SyncTask[], onlyCheck: boolean, signal?: AbortSignal): Promise<Outcome> {
    const dryRun = onlyCheck || this.#options.dryRun === true;
    this.#log.debug('Running tasks', { numTasks: tasks.length, dryRun });
    const pruned = tasks.filter((task) => task.isPrune);
    const applied = tasks.filter((task) => !task.isPrune);

    if (!dryRun) {
      const oldHooks = tasks.filter((task) => task.isHook && task.isPending && task.live !== undefined);
      const outcome = await runAll(oldHooks, (task) => this.#releaseOldHook(task, signal));
      if (outcome !== 'successful') return outcome;
    }
    if (pruned.some((task) => this.#needsConfirmation(task))) return 'pending';
    let outcome = await runAll(pruned, async (task) => {
      const [status, message] = await this.#prune(task, dryRun, signal);
      this.#reportRun(task, onlyCheck, status, message);
      return status === 'SyncFailed' ? 'failed' : 'successful';
    });
    if (outcome !== 'successful') return outcome;

    if (!dryRun) {
      const replaced = applied.filter((task) => task.isDeletedFirst);
      outcome = await runAll(replaced, (task) => this.#deleteOldHook(task, signal));
      if (outcome !== 'successful') return outcome;
    }
    // Each kind waits for the previous one, because it may depend on it.
    for (const group of groupByKind(applied)) {
      const next = await runAll(
        group.filter((task) => !(dryRun && task.skipDryRun)),
        async (task) => {
          const [status, message] = await this.#apply(task, dryRun, signal);
          this.#reportRun(task, onlyCheck, status, message);
          return status === 'SyncFailed' ? 'failed' : 'successful';
        },
      );
      if (next === 'failed') outcome = 'failed';
    }
    return outcome;
  }

  /** Records what a run did. The check before a sync only leaves results behind when it fails. */
  #reportRun(task: SyncTask, onlyCheck: boolean, status: ResultCode, message: string): void {
    if (onlyCheck && !this.#options.dryRun && status !== 'SyncFailed') return;
    const state = STATE_AFTER[status];
    // Nothing was created in a dry run, so there is nothing to wait for.
    this.#setResult(task, status, this.#options.dryRun && state === 'Running' ? 'Succeeded' : state, message);
  }

  /** Removes the finalizer of a hook that an earlier sync left behind. */
  async #releaseOldHook(task: SyncTask, signal?: AbortSignal): Promise<Outcome> {
    try {
      await this.#removeHookFinalizer(task, signal);
      return 'successful';
    } catch (error) {
      this.#setResult(task, task.status, 'Error', `failed to remove hook finalizer: ${errorMessage(error)}`);
      return 'failed';
    }
  }

  async #deleteOldHook(task: SyncTask, signal?: AbortSignal): Promise<Outcome> {
    try {
      await this.#delete(task, signal);
      return 'pending';
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) {
        task.live = undefined;
        return 'successful';
      }
      this.#setResult(task, task.status, 'Error', `failed to delete resource: ${errorMessage(error)}`);
      return 'failed';
    }
  }

  #pruneOption(task: SyncTask): string | undefined {
    return syncOptionValue(task.live, 'Prune') ?? this.#options.defaultPruneOption;
  }

  #needsConfirmation(task: SyncTask): boolean {
    return task.isPrune && !this.#options.pruneConfirmed && this.#pruneOption(task) === 'confirm';
  }

  async #prune(task: SyncTask, dryRun: boolean, signal?: AbortSignal): Promise<[ResultCode, string]> {
    if (!this.#options.prune) return ['PruneSkipped', 'ignored (requires pruning)'];
    if (this.#pruneOption(task) === 'false') return ['PruneSkipped', 'ignored (no prune)'];
    if (dryRun) return ['Pruned', 'pruned (dry run)'];
    if (getString(task.live, 'metadata', 'deletionTimestamp') === '') {
      const { propagationPolicy = 'Foreground' } = this.#options;
      try {
        await this.#cluster.delete(task.gvk, task.name, task.namespace, { propagationPolicy, signal });
      } catch (error) {
        return ['SyncFailed', errorMessage(error)];
      }
    }
    return ['Pruned', 'pruned'];
  }

  async #apply(task: SyncTask, onlyCheck: boolean, signal?: AbortSignal): Promise<[ResultCode, string]> {
    const { target, live } = task;
    if (target === undefined) throw new ArgoError('INTERNAL', 'a task without a target cannot be applied');
    // The check before a sync always runs in the client: the server would refuse objects whose namespace or CRD
    // is only created by this sync.
    const dryRun: DryRun = onlyCheck ? 'client' : 'none';
    try {
      const message = await this.#write(target, live, dryRun, signal);
      if (isCrd(target) && !onlyCheck) await this.#waitForCrd(target, signal);
      return ['Synced', message];
    } catch (error) {
      return ['SyncFailed', errorMessage(error)];
    }
  }

  async #write(
    target: KubernetesObject,
    live: KubernetesObject | undefined,
    dryRun: DryRun,
    signal?: AbortSignal,
  ): Promise<string> {
    const options = this.#options;
    const isSet = (option: string): boolean => hasSyncOption(target, option) || hasSyncOption(live, option);
    const force = options.force === true || isSet('Force=true');
    const validate = options.validate !== false && !hasSyncOption(target, 'Validate=false');
    const serverSide = this.#usesServerSideApply(target, dryRun);
    const manager = options.manager ?? DEFAULT_MANAGER;
    if (serverSide) await this.#migrate(live, manager, signal);

    if (options.replace !== true && !isSet('Replace=true')) {
      return this.#cluster.apply(target, { dryRun, force, validate, serverSide, manager, signal });
    }
    if (live === undefined) return this.#cluster.create(target, { dryRun, validate, signal });
    const { kind } = gvkOf(target);
    if (!isCrd(target) && kind !== NAMESPACE) return this.#cluster.replace(target, { dryRun, force, signal });
    // Replacing may delete and create again, which would take all custom resources or the whole namespace along.
    const resourceVersion = getString(live, 'metadata', 'resourceVersion');
    await this.#cluster.update(withMetadata(target, { resourceVersion }), { dryRun, signal });
    return `${kind}/${nameOf(target)} updated`;
  }

  /** The check before a sync does not use server-side applies, which fail while the namespace is missing. */
  #usesServerSideApply(target: KubernetesObject, dryRun: DryRun): boolean {
    if (dryRun !== 'none' || hasSyncOption(target, 'ServerSideApply=false')) return false;
    return this.#options.serverSideApply === true || hasSyncOption(target, 'ServerSideApply=true');
  }

  async #migrate(live: KubernetesObject | undefined, manager: string, signal?: AbortSignal): Promise<void> {
    const { migrateFrom = CLIENT_SIDE_MANAGER } = this.#options;
    if (live === undefined || !migrateFrom) return;
    const isUsed = (live.metadata?.managedFields ?? []).some(
      (entry) => entry.manager === migrateFrom && entry.operation === 'Update',
    );
    if (!isUsed) return;
    try {
      await this.#cluster.migrateFieldManager(live, migrateFrom, manager, signal);
    } catch (error) {
      const key = keyText(resourceKeyOf(live));
      throw wrapError(`Failed to perform client-side apply migration for ${key}`, error);
    }
  }

  /** Waits until the cluster serves a new kind, because the next tasks may create objects of it. */
  async #waitForCrd(target: KubernetesObject, signal?: AbortSignal): Promise<void> {
    const name = nameOf(target);
    const deadline = Date.now() + CRD_READY_TIMEOUT_MS;
    const gvk = { ...gvkOf(target), version: 'v1' };
    try {
      while (Date.now() < deadline) {
        const crd = await this.#cluster.get(gvk, name, '', signal);
        const established = getArray(crd, 'status', 'conditions').find(
          (condition) => getString(condition, 'type') === 'Established',
        );
        if (getString(established, 'status') === 'True') return;
        await sleep(CRD_POLL_INTERVAL_MS, signal);
      }
      this.#log.error(`failed to ensure that CRD ${name} is ready`);
    } catch (error) {
      this.#log.error(`failed to ensure that CRD ${name} is ready`, { error });
    }
  }

  // --- Hooks -----------------------------------------------------------------------------------------------------

  /** What the health of a hook says about its run. The state is empty when the check failed. */
  #hookState(live: KubernetesObject): { state: OperationPhase | ''; message: string; failed: boolean } {
    let health: HealthStatus | undefined;
    try {
      health = resourceHealth(live, this.#options.healthOverride);
    } catch (error) {
      return { state: '', message: `failed to get resource health: ${errorMessage(error)}`, failed: true };
    }
    if (!health?.status || health.status === 'Missing') {
      return { state: 'Succeeded', message: `${nameOf(live)} created`, failed: false };
    }
    const state = HOOK_STATES[health.status];
    return { state, message: health.message, failed: false };
  }

  /** Lets the cluster delete a hook that has ended. */
  async #releaseHook(task: SyncTask, signal?: AbortSignal): Promise<void> {
    try {
      await this.#removeHookFinalizer(task, signal);
    } catch (error) {
      this.#setResult(task, task.status, 'Error', `Failed to remove hook finalizer: ${errorMessage(error)}`);
    }
  }

  async #removeHookFinalizer(task: SyncTask, signal?: AbortSignal): Promise<void> {
    // A hook that runs in several phases has a task for each of them, but only one object.
    if (task.live !== undefined && this.#released.has(task.liveKey)) return;
    if (task.live !== undefined) this.#released.add(task.liveKey);
    // The hook may be missing in the cache but not in the cluster. Left alone it could never be deleted.
    else if (!(await this.#refreshLive(task, signal))) return;

    const attempt = async (): Promise<void> => {
      if (task.live === undefined) return;
      const finalizers = finalizersOf(task.live);
      if (!finalizers.includes(HOOK_FINALIZER)) return;
      const released = withMetadata(task.live, {
        finalizers: finalizers.filter((finalizer) => finalizer !== HOOK_FINALIZER),
      });
      try {
        task.live = await this.#cluster
          .update(released, { signal })
          .catch(rethrow('failed to update resource'));
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return;
        if (isArgoError(error, 'CONFLICT') && !(await this.#refreshLive(task, signal))) return;
        throw error;
      }
    };
    await retry(attempt, { ...RETRY, isRetryable: (error) => isArgoError(error, 'CONFLICT'), signal });
  }

  /** Reads the live object from the cluster. Returns false when there is none. */
  async #refreshLive(task: SyncTask, signal?: AbortSignal): Promise<boolean> {
    try {
      task.live = await this.#get(task, signal);
      return true;
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return false;
      throw error;
    }
  }

  async #deleteHooks(tasks: readonly SyncTask[], signal?: AbortSignal): Promise<void> {
    for (const task of tasks) {
      try {
        await this.#delete(task, signal);
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) continue;
        this.#setResult(task, task.status, 'Error', `failed to delete resource: ${errorMessage(error)}`);
      }
    }
  }

  /** Ends hooks that still run. Returns false when that failed for one of them. */
  async #stopHooks(tasks: readonly SyncTask[], signal?: AbortSignal): Promise<boolean> {
    let isClean = true;
    for (const task of tasks) if (task.isRunning && !(await this.#stopHook(task, signal))) isClean = false;
    return isClean;
  }

  async #stopHook(task: SyncTask, signal?: AbortSignal): Promise<boolean> {
    let action = 'Failed to get live resource';
    let failure: OperationPhase = 'Error';
    try {
      if (task.live === undefined && !(await this.#refreshLive(task, signal))) {
        this.#setResult(task, task.status, 'Succeeded', 'Terminated');
        return true;
      }
      if (task.live === undefined) return true;
      // It may have ended by itself since the last look.
      const { state, message, failed } = this.#hookState(task.live);
      if (failed) this.#setResult(task, task.status, 'Error', `Failed to get hook health: ${message}`);

      action = 'Failed to remove hook finalizer';
      await this.#removeHookFinalizer(task, signal);
      if (failed || state === 'Running' || task.isDeletedOn('HookFailed')) {
        action = 'Failed to delete';
        failure = 'Failed';
        await this.#delete(task, signal).catch((error: unknown) => {
          if (!isArgoError(error, 'NOT_FOUND')) throw error;
        });
      }
      if (isCompleted(state)) this.#setResult(task, task.status, state, message);
      else if (task.state !== 'Error') this.#setResult(task, task.status, 'Failed', 'Terminated');
      return true;
    } catch (error) {
      this.#setResult(task, task.status, failure, `${action}: ${errorMessage(error)}`);
      return false;
    }
  }

  // --- Cluster access and results --------------------------------------------------------------------------------

  #get(task: SyncTask, signal?: AbortSignal): Promise<KubernetesObject> {
    return this.#cluster
      .get(task.gvk, task.name, task.namespace, signal)
      .catch(rethrow('failed to get resource'));
  }

  #delete(task: SyncTask, signal?: AbortSignal): Promise<void> {
    const { propagationPolicy = 'Foreground' } = this.#options;
    return this.#cluster
      .delete(task.gvk, task.name, task.namespace, { propagationPolicy, signal })
      .catch(rethrow('failed to delete resource'));
  }

  #setPhase(phase: OperationPhase, message: string): void {
    if (phase !== this.#phase || message !== this.#message) {
      const change = `phase: ${this.#phase} -> ${phase}, message: '${this.#message}' -> '${message}'`;
      this.#log.info(`Updating operation state. ${change}`);
    }
    this.#phase = phase;
    this.#message = message;
  }

  /** Reports what the sync waits for. */
  #setWaiting(tasks: readonly SyncTask[], isDeleting: boolean): void {
    const hooks = tasks.filter((task) => task.isHook);
    const unconfirmed = tasks.filter((task) => this.#needsConfirmation(task));
    const first = unconfirmed[0] ?? hooks[0] ?? tasks[0];
    if (first === undefined) {
      this.#setPhase('Running', '');
      return;
    }
    let reason = hooks.length > 0 ? 'completion of hook' : 'healthy state of';
    if (isDeleting) reason = hooks.length > 0 ? 'deletion of hook' : 'deletion of';
    if (unconfirmed.length > 0) reason = 'pruning confirmation of';
    const others = (unconfirmed.length || tasks.length) - 1;
    const kind = hooks.length === tasks.length ? 'hooks' : 'resources';
    const more = others > 0 ? ` and ${others} more ${kind}` : '';
    this.#setPhase('Running', `waiting for ${reason} ${first.title}${more}`);
  }

  #setResult(task: SyncTask, status: ResultCode | '', state: OperationPhase | '', message: string): void {
    task.status = status;
    task.state = state;
    if (message !== '') task.message = message;

    const existing = this.#results.get(task.resultKey);
    const isChanged =
      existing?.status !== status || existing.hookPhase !== state || existing.message !== task.message;
    if (existing !== undefined) {
      existing.status = status;
      existing.hookPhase = state;
      existing.message = task.message;
    } else {
      this.#results.set(task.resultKey, {
        key: resourceKeyOf(task.object),
        version: task.gvk.version,
        images: imagesOf(task.object),
        order: this.#results.size + 1,
        status,
        message: task.message,
        hookType: task.isHook ? task.phase : '',
        hookPhase: state,
        syncPhase: task.phase,
      });
    }
    if (!isChanged) return;
    const { kind } = task.gvk;
    const fields = { namespace: task.namespace, kind, name: task.name, phase: task.phase };
    const text = `status: '${status}', phase: '${state}', message: '${task.message}'`;
    this.#log.info(`${existing ? 'Updating' : 'Adding'} resource result, ${text}`, fields);
  }
}

const STATE_AFTER: Record<ResultCode, OperationPhase> = {
  Synced: 'Running',
  SyncFailed: 'Failed',
  Pruned: 'Succeeded',
  PruneSkipped: 'Succeeded',
};

const HOOK_STATES: Record<Exclude<HealthStatusCode, 'Missing'>, OperationPhase> = {
  Unknown: 'Failed',
  Degraded: 'Failed',
  Progressing: 'Running',
  Suspended: 'Running',
  Healthy: 'Succeeded',
};

/** Rethrows an error with more context. */
const rethrow =
  (context: string) =>
  (error: unknown): never => {
    throw wrapError(context, error);
  };

const isSyncFailed = (task: SyncTask): boolean => task.status === 'SyncFailed';

const finalizersOf = (object: KubernetesObject): string[] => object.metadata?.finalizers ?? [];

const withMetadata = (object: KubernetesObject, metadata: ObjectMeta): KubernetesObject => ({
  ...object,
  metadata: { ...object.metadata, ...metadata },
});

function withReasons(message: string, tasks: readonly SyncTask[]): string {
  const reasons = [...new Set(tasks.map((task) => task.message))];
  return reasons.length > 0 ? `${message}, reason: ${reasons.join(',')}` : message;
}

/** Splits tasks where the kind changes. */
function groupByKind(tasks: readonly SyncTask[]): SyncTask[][] {
  const groups: SyncTask[][] = [];
  for (const task of tasks) {
    const group = groups.at(-1);
    if (group?.[0]?.gvk.kind === task.gvk.kind) group.push(task);
    else groups.push([task]);
  }
  return groups;
}

/** Runs all tasks side by side. One failure makes the outcome `failed`, else one that waits makes it `pending`. */
async function runAll(
  tasks: readonly SyncTask[],
  run: (task: SyncTask) => Promise<Outcome>,
): Promise<Outcome> {
  const outcomes = await mapConcurrent(tasks, MAX_CONCURRENCY, run);
  if (outcomes.includes('failed')) return 'failed';
  return outcomes.includes('pending') ? 'pending' : 'successful';
}
