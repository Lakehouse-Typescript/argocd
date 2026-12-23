/** The ApplicationSet controller. */
import type { Application, ApplicationSet, ApplicationsSyncPolicy } from '../../api/types.ts';
import { type StoreChange, storeKey } from '../../application/store.ts';
import { orAborted } from '../../async.ts';
import { type QueueLimits, WorkQueue } from '../../controller/work-queue.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { matchInList } from '../../glob/index.ts';
import { type Logger, silentLogger } from '../../log.ts';
import { ReconcileMetrics, type ReconcileResult } from '../../metrics/controller-runtime.ts';
import { MetricsRegistry } from '../../metrics/registry.ts';
import { WorkQueueMetrics } from '../../metrics/work-queue.ts';
import type { PolicySettings } from '../application-set.ts';
import type { GeneratorServices } from '../generators/index.ts';
import { type GeneratorServicesOptions, generatorServices } from '../services.ts';
import { ClusterEvents } from './events.ts';
import { LeaderElection } from './leader-election.ts';
import { ControllerMetrics } from './metrics.ts';
import { ControllerObjects } from './objects.ts';
import { Reconciler } from './reconciler.ts';
import { appSetsToWake, dependsOnClusters, isAppSetChangeRelevant } from './triggers.ts';

/** Longest delay that a timer of Node.js can have. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** ApplicationSets that are worked on at the same time. */
const DEFAULT_WORKERS = 10;

/** Name of the queue in the metrics. */
const QUEUE_NAME = 'applicationset';

const POLICIES: ReadonlySet<string> = new Set(['sync', 'create-only', 'create-update', 'create-delete']);

/** Options of {@link ApplicationSetController}. The defaults are those of the original. */
export interface ApplicationSetControllerOptions extends GeneratorServicesOptions {
  /** Other namespaces that may have ApplicationSets; patterns are allowed. */
  namespaces?: readonly string[];
  /** What the controller may do with Applications: `sync` (default), `create-only`, `create-update`, `create-delete`. */
  policy?: string;
  /** ApplicationSets can choose their own policy. By default only when `policy` is not set. */
  allowPolicyOverride?: boolean;
  /** Let the API server check all changes without storing them. */
  dryRun?: boolean;
  /** Support the strategy `RollingSync`. */
  progressiveSyncs?: boolean;
  /** Time that Applications have to notice a change during a rollout before they are refreshed. */
  refreshGracePeriodSeconds?: number;
  /** ApplicationSets to work on at the same time. */
  concurrentReconciliations?: number;
  /** Applications of one ApplicationSet to write at the same time. */
  concurrentApplicationUpdates?: number;
  /** Annotations and labels that every Application keeps, whatever its ApplicationSet says. */
  preservedAnnotations?: readonly string[];
  preservedLabels?: readonly string[];
  /** Limits the list of resources in the status; 0 for no limit. */
  maxResourcesStatusCount?: number;
  /** How often Git, OCI and cluster decision generators run when they do not say so themselves. */
  requeueAfterMs?: number;
  /** Labels of ApplicationSets that the metrics show. */
  metricsLabels?: readonly string[];
  /** Only work while no other replica does. Without it there must be only one controller. */
  leaderElection?: boolean;
  /** How soon failed work is tried again. */
  queueLimits?: Partial<QueueLimits>;
  /** Everything that the controller measures goes here. */
  metrics?: MetricsRegistry;
}

/** Keeps the Applications of all ApplicationSets up to date until it is closed. */
export class ApplicationSetController implements AsyncDisposable {
  /** Everything that the controller measures. */
  readonly metrics: MetricsRegistry;
  /** ApplicationSets, Applications and projects as the controller knows them. */
  readonly objects: ControllerObjects;
  /** What generators work with. */
  readonly services: GeneratorServices;
  readonly #options: ApplicationSetControllerOptions;
  readonly #logger: Logger;
  readonly #events: ClusterEvents;
  readonly #reconciler: Reconciler;
  readonly #queue: WorkQueue;
  readonly #reconciles: ReconcileMetrics;
  readonly #timers = new Map<string, NodeJS.Timeout>();
  /** Aborted when the controller is closed. */
  readonly #stop = new AbortController();
  #isReady = false;
  #done: Promise<void> = Promise.resolve();

  private constructor(options: ApplicationSetControllerOptions) {
    const { kube, settings, namespaces = [], dryRun = false, logger = silentLogger } = options;
    const { scm = {}, progressiveSyncs = false } = options;
    const policy = readPolicy(options);
    if (namespaces.length > 0 && scm.enabled !== false && !scm.allowedProviders?.length)
      throw new ArgoError(
        'CONFIG_INVALID',
        'When enabling applicationset in any namespace using applicationset-namespaces, you must either set --enable-scm-providers=false or specify --allowed-scm-providers',
      );
    this.#options = options;
    this.#logger = logger;
    this.metrics = options.metrics ?? new MetricsRegistry();
    const namespace = settings.getNamespace();
    const watchedNamespace = namespaces.length === 0 ? namespace : '';
    this.objects = new ControllerObjects({ kube, namespace, watchedNamespace, dryRun, logger });
    this.services = generatorServices(options, this.metrics, this.objects.reader);
    this.#events = new ClusterEvents(kube, logger);
    this.#reconciler = new Reconciler({
      objects: this.objects,
      services: this.services,
      events: this.#events,
      metrics: new ControllerMetrics(this.metrics, () => this.appSets(), options.metricsLabels ?? []),
      settings: {
        policy,
        progressiveSyncs,
        refreshGracePeriodMs: (options.refreshGracePeriodSeconds ?? 30) * 1000,
        preservedAnnotations: options.preservedAnnotations ?? [],
        preservedLabels: options.preservedLabels ?? [],
        maxResourcesStatusCount: options.maxResourcesStatusCount ?? 5000,
        concurrentApplicationUpdates: options.concurrentApplicationUpdates ?? 1,
        requeueAfterMs: options.requeueAfterMs ?? 180_000,
      },
      logger,
    });
    const queues = new WorkQueueMetrics(this.metrics);
    this.#queue = new WorkQueue({
      limits: { maxDelayMs: 1_000_000, ...options.queueLimits },
      observer: queues.observer(QUEUE_NAME),
      logger,
    });
    queues.watch(QUEUE_NAME, this.#queue);
    this.#reconciles = new ReconcileMetrics(this.metrics, {
      controller: QUEUE_NAME,
      queue: this.#queue,
      workers: options.concurrentReconciliations ?? DEFAULT_WORKERS,
    });
    this.objects.applicationSets.onChange((change) => this.#onAppSetChange(change));
    this.objects.onApplicationChange((change) => this.#onApplicationChange(change));
  }

  /**
   * Starts a controller. It knows all objects when this returns. Throws CONFIG_INVALID when the options do not fit
   * together. The signal only counts until then.
   */
  static async start(
    options: ApplicationSetControllerOptions,
    signal?: AbortSignal,
  ): Promise<ApplicationSetController> {
    const controller = new ApplicationSetController(options);
    const ready = new Promise<void>((resolve) => {
      controller.#done = controller.#run(resolve);
    });
    // Whoever is interested in the end asks for it with `done`.
    controller.#done.catch(() => undefined);
    try {
      await orAborted(Promise.race([ready, controller.#done]), signal);
      return controller;
    } catch (error) {
      await controller.close();
      throw error;
    }
  }

  /**
   * Settled when the controller has stopped. It rejects with UNAVAILABLE when another replica may have become the leader;
   * the process should end then.
   */
  get done(): Promise<void> {
    return this.#done;
  }

  /** Ends what the controller has begun, and stops. */
  async close(): Promise<void> {
    this.#stop.abort();
    await this.#done.catch(() => undefined);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** True while the controller knows all objects. */
  get isReady(): boolean {
    return this.#isReady;
  }

  /** True when the controller looks after the ApplicationSets of a namespace. */
  isNamespaceAllowed(namespace: string): boolean {
    return (
      namespace === this.services.namespace ||
      matchInList(this.#options.namespaces ?? [], namespace, 'regexp', this.#logger)
    );
  }

  /** The ApplicationSets that the controller looks after; none before it is ready. */
  *appSets(): Generator<ApplicationSet, void, undefined> {
    for (const appSet of this.objects.applicationSets.values())
      if (this.isNamespaceAllowed(appSet.metadata.namespace ?? '')) yield appSet;
  }

  /** Has the controller look at the sources of an ApplicationSet again, as a webhook does. */
  requestRefresh(appSet: ApplicationSet, signal: AbortSignal): Promise<void> {
    return this.objects.requestRefresh(appSet, signal);
  }

  async #run(onReady: () => void): Promise<void> {
    const { signal } = this.#stop;
    const { settings } = this.#options;
    const stopWatching = settings.store.clusterSecrets.onChange(() => this.#onClusterChange());
    const failed = new AbortController();
    let working: Promise<void> = Promise.resolve();
    try {
      await this.objects.follow(AbortSignal.any([signal, failed.signal]), () => {
        this.#isReady = true;
        working = this.#work(signal).catch((error: unknown) => failed.abort(error));
        onReady();
      });
    } finally {
      stopWatching();
      await working;
      this.#isReady = false;
      for (const timer of this.#timers.values()) clearTimeout(timer);
      this.#timers.clear();
      await this.#events.close();
    }
    if (failed.signal.aborted) throw failed.signal.reason;
  }

  #work(signal: AbortSignal): Promise<void> {
    const {
      kube,
      settings,
      concurrentReconciliations = DEFAULT_WORKERS,
      leaderElection = false,
    } = this.#options;
    const work = (stop: AbortSignal): Promise<void> =>
      this.#queue.run(concurrentReconciliations, (key, stopKey) => this.#process(key, stopKey), stop);
    if (!leaderElection) return work(signal);
    const namespace = settings.getNamespace();
    return new LeaderElection({ kube, namespace, logger: this.#logger }).lead(work, signal);
  }

  async #process(key: string, signal: AbortSignal): Promise<void> {
    // The next look counts from this one.
    clearTimeout(this.#timers.get(key));
    this.#timers.delete(key);
    const started = performance.now();
    const count = (result: ReconcileResult): void =>
      this.#reconciles.count(result, performance.now() - started);
    try {
      const wait = await this.#reconciler.reconcile(key, signal);
      count(wait > 0 ? 'requeue_after' : 'success');
      this.#queue.forget(key);
      if (wait <= 0 || signal.aborted) return;
      const wake = (): void => {
        this.#timers.delete(key);
        this.#queue.add(key);
      };
      this.#timers.set(key, setTimeout(wake, Math.min(wait, MAX_TIMER_MS)));
    } catch (error) {
      count('error');
      if (signal.aborted) return;
      this.#logger.error(`Reconciler error: ${errorMessage(error)}`, { applicationset: key });
      this.#queue.addRateLimited(key);
    }
  }

  #onAppSetChange({ before, after }: StoreChange<ApplicationSet>): void {
    const appSet = after ?? before;
    if (!appSet || !this.isNamespaceAllowed(appSet.metadata.namespace ?? '')) return;
    const { progressiveSyncs = false } = this.#options;
    if (before && after && !isAppSetChangeRelevant(before, after, progressiveSyncs)) return;
    this.#queue.add(storeKey(appSet));
  }

  #onApplicationChange(change: StoreChange<Application>): void {
    const { namespace = '' } = (change.after ?? change.before)?.metadata ?? {};
    if (!this.isNamespaceAllowed(namespace)) return;
    for (const key of appSetsToWake(change, this.#options.progressiveSyncs === true)) this.#queue.add(key);
  }

  #onClusterChange(): void {
    for (const appSet of this.appSets())
      if (dependsOnClusters(appSet, this.#logger)) this.#queue.add(storeKey(appSet));
  }
}

function readPolicy({
  policy = '',
  allowPolicyOverride = policy === '',
}: ApplicationSetControllerOptions): PolicySettings {
  if (policy !== '' && !isPolicy(policy))
    throw new ArgoError(
      'CONFIG_INVALID',
      'Policy value can be: sync, create-only, create-update, create-delete, default value: sync',
    );
  return { policy: policy === '' ? 'sync' : policy, isOverridable: allowPolicyOverride };
}

const isPolicy = (policy: string): policy is ApplicationsSyncPolicy => POLICIES.has(policy);
