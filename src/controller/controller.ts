/** The application controller: keeps the clusters in line with what stands in Git, and tells what differs. */
import { setMaxListeners } from 'node:events';
import { hostname as osHostname } from 'node:os';
import type { Application, AppProject, Cluster, ClusterInfo } from '../api/types.ts';
import { instanceName } from '../application/index.ts';
import { KubeApplications } from '../application/kube-client.ts';
import { ResourceStore, type StoreChange, storeKey } from '../application/store.ts';
import { repeat } from '../async.ts';
import type { WriteGate } from '../cluster/apply.ts';
import type { ClusterCacheSettings } from '../cluster/cache-settings.ts';
import type { KubeClient, KubeClientOptions } from '../cluster/client.ts';
import type { ConnectCluster } from '../cluster/config.ts';
import { ClusterLiveState } from '../cluster/live-state.ts';
import type { CommitService } from '../commit/index.ts';
import { errorMessage, isArgoError } from '../errors.ts';
import { customHealthChecks } from '../health/custom.ts';
import { Hydrator, hydrationProcessors } from '../hydrator/index.ts';
import { Semaphore } from '../locks.ts';
import { type Logger, silentLogger } from '../log.ts';
import { MetricsServer } from '../metrics/server.ts';
import { type AuditEvent, AuditLogger } from '../project/audit-log.ts';
import { getDestinationServer } from '../project/destinations.ts';
import type { RepoService } from '../repo/types.ts';
import { type Database, projectContext } from '../settings/database.ts';
import type { SettingsManager } from '../settings/manager.ts';
import { SERVER_VERSION } from '../version.ts';
import { ApplicationWriter } from './application-writer.ts';
import type { SelfHealBackoff } from './auto-sync.ts';
import { ClusterInfoUpdater } from './cluster-info.ts';
import { StateComparer } from './compare.ts';
import { ApplicationDeleter } from './deletion.ts';
import { eventLabels } from './event-labels.ts';
import { ManifestLoader } from './manifests.ts';
import { ControllerMetricsRecorder } from './metrics.ts';
import { OperationRunner } from './operation.ts';
import type { AppStateCache } from './ports.ts';
import { ProjectCache } from './project-cache.ts';
import { ControllerQueues } from './queues.ts';
import { ApplicationReconciler } from './reconciler.ts';
import { ApplicationRefresher } from './refresh.ts';
import { ShardKeeper } from './shard-keeper.ts';
import { shardOfHostname } from './shard-mapping.ts';
import { ClusterSharding, type ShardingAlgorithm } from './sharding.ts';
import { ApplicationSyncer } from './sync.ts';
import { ControllerTriggers } from './triggers.ts';
import type { QueueLimits } from './work-queue.ts';

const COMPONENT = 'argocd-application-controller';
const EVENTS = { group: '', version: 'v1', name: 'events', namespaced: true };

/** Where the controller stores what it found out, for the API server. */
export interface ControllerCache extends AppStateCache {
  setClusterInfo(server: string, info: ClusterInfo): Promise<void>;
}

/** How several controllers share the clusters. */
export interface ShardingOptions {
  /** Number of this controller; by default its hostname tells. */
  shard?: number | undefined;
  /** Number of all controllers. Not used with `dynamic`. */
  replicas?: number | undefined;
  algorithm?: ShardingAlgorithm | undefined;
  /** Lets the controllers of a Deployment find out by themselves who does what. */
  dynamic?: { deployment: string; heartbeatMs: number } | undefined;
  /** Name of this controller; that of the computer by default. */
  hostname?: string | undefined;
}

/** How the controller works. Everything has the defaults of the original. */
export interface ControllerTuning {
  /** Time after which an application is compared again although nothing happened; 0 for never. */
  resyncMs?: number;
  /** Upper limit of a random delay for {@link resyncMs}, so that not all applications are compared at once. */
  resyncJitterMs?: number;
  /** Time after which the manifests of an application are generated again although nothing changed; 0 for never. */
  hardResyncMs?: number;
  /** How long failures of the repo server are ignored. */
  repoErrorGraceMs?: number;
  /** Pause between attempts to undo changes in a cluster. */
  selfHeal?: number | SelfHealBackoff;
  /** Time after which a sync is terminated; 0 for no limit. */
  syncTimeoutMs?: number;
  /** Pause between two waves of a sync. */
  waveDelayMs?: number;
  /** Applications to compare at the same time. */
  statusWorkers?: number;
  /** Applications to sync at the same time. */
  operationWorkers?: number;
  /** Groups of applications to hydrate at the same time. */
  hydrationWorkers?: number;
  /** Writes to all clusters at the same time; 0 for no limit. */
  maxWrites?: number;
  /** Lets the API servers find the differences, for applications without a setting of their own. */
  serverSideDiff?: boolean;
  /** Stores the health of each resource in the application, too. */
  persistResourceHealth?: boolean;
  /** Longest run of one jq expression in an ignore rule. */
  jqTimeoutMs?: number;
  /** Pause between two reports about the state of the clusters. */
  clusterInfoMs?: number;
  queueLimits?: Partial<QueueLimits>;
  clusterCache?: Partial<ClusterCacheSettings>;
  clusterClient?: KubeClientOptions;
}

/** Options of {@link ApplicationController.start}. */
export interface ApplicationControllerOptions {
  /** For the cluster that Argo CD runs in. The caller closes it, like everything else that it passes. */
  client: KubeClient;
  settings: SettingsManager;
  database: Database;
  repoService: RepoService;
  /** Commits rendered manifests. With it, the controller hydrates applications that have a `sourceHydrator`. */
  commitService?: CommitService | undefined;
  cache: ControllerCache;
  /** Namespaces with applications besides that of Argo CD; patterns are allowed. */
  applicationNamespaces?: readonly string[];
  sharding?: ShardingOptions;
  tuning?: ControllerTuning;
  /** Finds out how to reach the clusters of applications; by default from their configuration. */
  connect?: ConnectCluster;
  /** Reasons of the Kubernetes events to create; `all` by default. */
  eventReasons?: readonly string[];
  metrics?: ControllerMetricsRecorder;
  /** Port for metrics and health checks; none by default. 0 picks a free one. */
  metricsPort?: number;
  /** Time after which the metrics start again from nothing; never by default. */
  metricsExpirationMs?: number;
  logger?: Logger;
}

type TuningDefaults = Required<
  Pick<
    ControllerTuning,
    | 'resyncMs'
    | 'resyncJitterMs'
    | 'hardResyncMs'
    | 'selfHeal'
    | 'syncTimeoutMs'
    | 'statusWorkers'
    | 'operationWorkers'
    | 'hydrationWorkers'
    | 'maxWrites'
    | 'clusterInfoMs'
  >
>;

const DEFAULTS: TuningDefaults = {
  resyncMs: 120_000,
  resyncJitterMs: 60_000,
  hardResyncMs: 0,
  selfHeal: { initialMs: 2000, factor: 3, maxMs: 300_000 },
  syncTimeoutMs: 0,
  statusWorkers: 20,
  operationWorkers: 10,
  hydrationWorkers: 5,
  maxWrites: 20,
  clusterInfoMs: 10_000,
};

/**
 * Follows the applications of an installation of Argo CD, compares each with its sources, and syncs it on request or
 * by itself. All progress is stored in the applications, so the controller can stop at any time.
 *
 * ```ts
 * const controller = await ApplicationController.start({ client, settings, database, repoService, cache });
 * // …
 * await controller.close();
 * ```
 */
export class ApplicationController implements AsyncDisposable {
  readonly #options: ApplicationControllerOptions;
  readonly #tuning: ControllerTuning & TuningDefaults;
  readonly #logger: Logger;
  readonly #metrics: ControllerMetricsRecorder;
  readonly #sharding: ClusterSharding;
  readonly #keeper: ShardKeeper | undefined;

  readonly #applications: ResourceStore<Application>;
  readonly #projects: ResourceStore<AppProject>;
  readonly #projectSource: ProjectCache;
  readonly #client: KubeApplications;
  readonly #queues: ControllerQueues;
  readonly #liveState: ClusterLiveState;
  readonly #triggers: ControllerTriggers;
  readonly #reconciler: ApplicationReconciler;
  readonly #hydrator: Hydrator | undefined;

  readonly #abort = new AbortController();
  /** Everything that runs until the controller is closed. */
  readonly #running: Promise<void>[] = [];
  /** Ends the subscriptions of the controller. */
  readonly #subscriptions: (() => void)[] = [];
  #metricsServer: MetricsServer | undefined;
  #closing: Promise<void> | undefined;

  private constructor(
    options: ApplicationControllerOptions,
    sharding: ClusterSharding,
    keeper: ShardKeeper | undefined,
  ) {
    const { client: kube, settings, database, repoService, cache, logger = silentLogger } = options;
    const { namespace } = settings.store;
    const tuning = { ...DEFAULTS, ...withoutUndefined(options.tuning ?? {}) };
    const { resyncMs, jqTimeoutMs, waveDelayMs } = tuning;
    this.#options = options;
    this.#tuning = tuning;
    this.#logger = logger;
    this.#sharding = sharding;
    this.#keeper = keeper;
    this.#metrics = options.metrics ?? new ControllerMetricsRecorder({ version: SERVER_VERSION, logger });
    // Each worker and each request listens to this signal.
    setMaxListeners(0, this.#abort.signal);

    const applications = new ResourceStore<Application>(logger);
    const projects = new ResourceStore<AppProject>(logger);
    this.#applications = applications;
    this.#projects = projects;
    const { applicationNamespaces = [] } = options;
    const client = new KubeApplications(kube, { namespace, allNamespaces: applicationNamespaces.length > 0 });
    this.#client = client;
    this.#projectSource = new ProjectCache(
      projectContext(settings, database, (name) => projects.get(`${namespace}/${name}`), logger),
    );
    const projectSource = this.#projectSource;
    this.#queues = new ControllerQueues({
      limits: tuning.queueLimits,
      metrics: this.#metrics.queues,
      logger,
    });
    this.#liveState = this.#createLiveState();

    const common = {
      settings,
      database,
      liveState: this.#liveState,
      repoService,
      cache,
      namespace,
      logger,
    };
    const writer = new ApplicationWriter({
      client,
      store: applications,
      recordEvent: this.#eventRecorder(),
      onGone: (application) => this.#forget(application),
      logger,
    });
    const comparer = new StateComparer({
      ...common,
      statusRefreshMs: resyncMs,
      repoErrorGraceMs: tuning.repoErrorGraceMs ?? resyncMs + tuning.resyncJitterMs,
      ...(tuning.serverSideDiff !== undefined && { serverSideDiff: tuning.serverSideDiff }),
      ...(jqTimeoutMs !== undefined && { jqTimeoutMs }),
    });
    const syncer = new ApplicationSyncer({
      ...common,
      comparer,
      ...(waveDelayMs !== undefined && { waveDelayMs }),
      saveHistory: async (application, history) => {
        await writer.patch(application, 'merge', { status: { history } });
      },
    });
    const triggers = new ControllerTriggers({
      applications,
      projectSource,
      database,
      sharding,
      scheduler: this.#queues,
      cache,
      namespace,
      applicationNamespaces,
      jitterMs: tuning.resyncJitterMs,
      logger,
    });
    this.#triggers = triggers;
    const manifests = new ManifestLoader(common);
    const refresher = new ApplicationRefresher({
      ...common,
      client,
      store: applications,
      writer,
      comparer,
      projects: projectSource,
      selfHeal: tuning.selfHeal,
      persistResourceHealth: tuning.persistResourceHealth ?? false,
      requestRefresh: (application, level, afterMs) =>
        this.#queues.requestRefresh(storeKey(application), level, afterMs),
      onOrphans: (application, count) => this.#metrics.setOrphanedResources(application, count),
      isApplication: (instance) => applications.get(triggers.keyOf(instance)) !== undefined,
    });
    this.#reconciler = new ApplicationReconciler({
      client,
      applications,
      projects,
      projectSource,
      writer,
      refresher,
      runner: new OperationRunner({
        syncer,
        projects: projectSource,
        writer,
        syncTimeoutMs: tuning.syncTimeoutMs,
        onCompleted: (application, state) => {
          this.#metrics.countOperation(application, this.#serverOrNothing(application), state);
          this.#reconciler.onOperationCompleted(application, state);
        },
        logger,
      }),
      deleter: new ApplicationDeleter({ ...common, client, manifests }),
      scheduler: this.#queues,
      timeouts: { refreshMs: resyncMs, hardRefreshMs: tuning.hardResyncMs },
      namespace,
      isNamespaceAllowed: triggers.isNamespaceAllowed,
      metrics: this.#metrics,
      logger,
    });
    if (options.commitService)
      this.#hydrator = new Hydrator({
        applications: () => this.#processed(),
        projects: projectSource,
        manifests,
        repositories: database,
        settings,
        repoService,
        commitService: options.commitService,
        writer,
        refreshTimeoutMs: resyncMs,
        logger,
      });
  }

  /** Starts a controller. It has read all applications and projects when this returns. */
  static async start(options: ApplicationControllerOptions): Promise<ApplicationController> {
    const { sharding, keeper } = await createSharding(options);
    const controller = new ApplicationController(options, sharding, keeper);
    try {
      await controller.#start();
    } catch (error) {
      await controller.close();
      throw error;
    }
    return controller;
  }

  /** The port with metrics and health checks, when there is one. */
  get metricsPort(): number | undefined {
    return this.#metricsServer?.port;
  }

  async #start(): Promise<void> {
    const { signal } = this.#abort;
    const { metricsPort, metricsExpirationMs = 0, settings } = this.#options;
    const { statusWorkers, operationWorkers, clusterInfoMs, resyncMs, hardResyncMs } = this.#tuning;

    await Promise.all([
      this.#follow(this.#applications, this.#client.watchApplications),
      this.#follow(this.#projects, this.#client.watchProjects),
    ]);
    this.#watchClusters();
    this.#subscriptions.push(
      this.#projects.onChange((change) => {
        this.#projectSource.invalidate();
        this.#triggers.onProjectChange(change);
      }),
      this.#applications.onChange((change) => this.#onApplicationChange(change)),
      settings.subscribe(() => this.#liveState.settingsChanged()),
      settings.onRepoOrClusterChanged(() => this.#projectSource.invalidate()),
    );
    for (const project of this.#projects.values())
      this.#triggers.onProjectChange({ before: undefined, after: project });
    for (const application of this.#applications.values())
      this.#onApplicationChange({ before: undefined, after: application });
    this.#warmUp();

    this.#metrics.observe({
      applications: () => this.#processed(),
      serverOf: (application) => this.#serverOf(application),
      statuses: () => this.#liveState.statuses(),
      clusters: () => this.#options.database.listClusters(),
    });
    if (metricsPort !== undefined)
      this.#metricsServer = await MetricsServer.start({
        registry: this.#metrics.registry,
        port: metricsPort,
        checkHealth: () => this.#keeper?.checkHealth(),
        logger: this.#logger,
      });
    if (metricsExpirationMs > 0)
      this.#running.push(repeat(metricsExpirationMs, async () => this.#metrics.expire(), signal));

    const { refreshes, operations, projects, comparisons } = this.#queues;
    this.#running.push(
      refreshes.run(statusWorkers, (key, stop) => this.#reconciler.refresh(key, stop), signal),
      operations.run(operationWorkers, (key, stop) => this.#reconciler.operate(key, stop), signal),
      projects.run(1, (key, stop) => this.#reconciler.finalizeProject(key, stop), signal),
      comparisons.run(1, async (key) => this.#queues.startComparison(key), signal),
    );
    if (this.#hydrator) this.#startHydrator(this.#hydrator);

    const clusterInfo = this.#clusterInfoUpdater();
    this.#running.push(
      clusterInfo.update().then(() => repeat(clusterInfoMs, () => clusterInfo.update(), signal)),
    );
    const periods = [resyncMs, hardResyncMs].filter((period) => period > 0);
    if (periods.length > 0)
      this.#running.push(
        repeat(Math.min(...periods), () => this.#triggers.resync(this.#projects.values()), signal),
      );
    const heartbeatMs = this.#options.sharding?.dynamic?.heartbeatMs;
    if (this.#keeper && heartbeatMs !== undefined)
      this.#running.push(repeat(heartbeatMs, () => this.#renewShard(), signal));
  }

  #startHydrator(hydrator: Hydrator): void {
    const { signal } = this.#abort;
    const { hydrationChecks, hydrations } = this.#queues;
    const workers = hydrationProcessors(this.#tuning.hydrationWorkers, this.#logger);
    const check = async (key: string, stop: AbortSignal): Promise<void> => {
      const application = this.#applications.get(key);
      const group = application && (await hydrator.evaluate(application, stop));
      if (group !== undefined) hydrations.addRateLimited(group);
    };
    this.#running.push(
      hydrationChecks.run(1, check, signal),
      hydrations.run(workers, (group, stop) => hydrator.hydrate(group, stop), signal),
    );
  }

  /** Keeps a store up to date. Returns when it has all objects. */
  #follow<T extends Application | AppProject>(
    store: ResourceStore<T>,
    watch: Parameters<ResourceStore<T>['follow']>[0],
  ): Promise<void> {
    return new Promise((resolve) => {
      this.#running.push(store.follow(watch, this.#abort.signal, resolve));
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Changes

  #onApplicationChange(change: StoreChange<Application>): void {
    this.#triggers.onApplicationChange(change);
    if (change.before && !change.after) this.#forget(change.before);
    if (this.#hydrator && change.after && this.#triggers.canProcess(change.after))
      this.#queues.hydrationChecks.addRateLimited(storeKey(change.after));
  }

  /** Drops what is only kept for applications that exist. */
  #forget(application: Application): void {
    this.#metrics.forget(application);
    this.#queues.forget(storeKey(application));
  }

  #watchClusters(): void {
    const { clusters } = this.#options.database;
    const share = (cluster: Cluster): void =>
      this.#sharding.setCluster({ id: clusters.idOf(cluster.server), cluster });
    // The share of this controller is only right once all clusters and applications are known.
    for (const cluster of clusters.list()) share(cluster);
    for (const application of this.#applications.values())
      if (this.#triggers.isNamespaceAllowed(application.metadata.namespace ?? ''))
        this.#sharding.setApplication(application);
    let isStarted = false;
    this.#subscriptions.push(
      clusters.watch({
        added: (cluster) => {
          share(cluster);
          if (isStarted) this.#warmUp();
        },
        changed: (before, after) => {
          if (before.server !== after.server) {
            this.#sharding.deleteCluster(before.server);
            this.#liveState.removeCluster(before.server);
          }
          share(after);
          this.#liveState.updateCluster(after);
        },
        deleted: (server) => {
          this.#sharding.deleteCluster(server);
          this.#liveState.removeCluster(server);
        },
      }),
    );
    isStarted = true;
  }

  /** Starts to follow the clusters with applications, so that changes there are noticed. */
  #warmUp(): void {
    const servers = new Set<string>();
    for (const application of this.#processed()) servers.add(this.#serverOrNothing(application));
    for (const cluster of this.#options.database.listClusters()) {
      if (!servers.has(cluster.server) || !this.#sharding.isManaged(cluster)) continue;
      // Applications report the failure when they are compared.
      this.#liveState.getCluster(cluster, this.#abort.signal).catch(() => undefined);
    }
  }

  async #renewShard(): Promise<void> {
    if (!(await this.#keeper?.renew(this.#sharding, this.#abort.signal))) return;
    for (const { server } of this.#liveState.statuses())
      if (!this.#sharding.isManagedServer(server)) this.#liveState.removeCluster(server);
    this.#triggers.onShardChange();
    this.#warmUp();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Parts

  #createLiveState(): ClusterLiveState {
    const { settings, connect } = this.#options;
    const { clusterCache, clusterClient, jqTimeoutMs, maxWrites } = this.#tuning;
    const metrics = this.#metrics;
    const writes = new Semaphore(Math.max(0, maxWrites));
    const gate: WriteGate = async (command, signal) => {
      metrics.countCommand(command);
      const release = await writes.acquire(signal);
      metrics.addPendingCommand(command, 1);
      return () => {
        metrics.addPendingCommand(command, -1);
        release();
      };
    };
    return new ClusterLiveState({
      settings,
      namespace: settings.store.namespace,
      healthOverride: customHealthChecks,
      onApplicationsChanged: (owners, reference) => this.#triggers.onObjectChange(owners, reference),
      applicationsWithDefinition: (server, name) => this.#applicationsWithDefinition(server, name),
      isManagedCluster: (cluster) => this.#sharding.isManaged(cluster),
      onEvent: (server, group, kind) => metrics.countClusterEvent(server, group, kind),
      onEventsProcessed: (server, milliseconds, count) =>
        metrics.observeClusterEvents(server, milliseconds, count),
      onApplicationRequest: (application, server, request) =>
        metrics.countRequest(application, server, request),
      gate,
      ...(clusterCache && { cache: clusterCache }),
      ...(connect && { connect }),
      client: { metrics: metrics.clients, ...clusterClient },
      ...(jqTimeoutMs !== undefined && { jqTimeoutMs }),
      logger: this.#logger,
    });
  }

  #eventRecorder(): (application: Application, event: AuditEvent) => void {
    const { client, settings, eventReasons } = this.#options;
    const { signal } = this.#abort;
    const audit = new AuditLogger({
      namespace: settings.store.namespace,
      component: COMPONENT,
      ...(eventReasons && { enabledReasons: eventReasons }),
      createEvent: (event) =>
        client.create(EVENTS, event, { namespace: event.metadata?.namespace ?? '', signal }),
      logger: this.#logger,
    });
    return (application, event) => {
      let project: AppProject | undefined;
      try {
        project = this.#projectSource.getProject(application);
      } catch {
        // An event without the labels of the project is better than none.
      }
      void audit.logAppEvent(application, { ...event, labels: eventLabels(application, project, settings) });
    };
  }

  #clusterInfoUpdater(): ClusterInfoUpdater {
    const { database, cache } = this.#options;
    return new ClusterInfoUpdater({
      clusters: () => database.listClusters().filter((cluster) => this.#sharding.isManaged(cluster)),
      statuses: () => this.#liveState.statuses(),
      applications: () => this.#applications.values(),
      serverOf: (application) => {
        this.#projectSource.getProject(application);
        return this.#serverOf(application);
      },
      save: (server, info) => cache.setClusterInfo(server, info),
      updateCluster: (cluster) => database.clusters.update(cluster, this.#abort.signal),
      logger: this.#logger,
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Applications

  /** The applications that this controller looks after. */
  *#processed(): Generator<Application, void, undefined> {
    for (const application of this.#applications.values())
      if (this.#triggers.canProcess(application)) yield application;
  }

  #serverOf({ spec }: Application): string {
    return getDestinationServer(spec.destination, this.#options.database);
  }

  #serverOrNothing(application: Application): string {
    try {
      return this.#serverOf(application);
    } catch {
      return '';
    }
  }

  /** Names of the applications that deploy a custom resource definition to a cluster. */
  *#applicationsWithDefinition(server: string, name: string): Generator<string, void, undefined> {
    const { namespace } = this.#options.settings.store;
    for (const application of this.#applications.values()) {
      const { resources = [] } = application.status ?? {};
      const isDeployed = resources.some(
        (resource) =>
          resource.name === name &&
          resource.kind === 'CustomResourceDefinition' &&
          resource.group === 'apiextensions.k8s.io',
      );
      if (isDeployed && this.#serverOrNothing(application) === server)
        yield instanceName(application, namespace);
    }
  }

  /** Stops all work. What was running is given up and goes on when a controller starts again. */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    for (const stop of this.#subscriptions) stop();
    this.#abort.abort();
    this.#liveState.close();
    const results = await Promise.allSettled([...this.#running, this.#metricsServer?.close()]);
    for (const result of results)
      if (result.status === 'rejected' && !isArgoError(result.reason, 'ABORTED'))
        this.#logger.error(`Failed to stop: ${errorMessage(result.reason)}`);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Finds out which part of the work a controller has. */
async function createSharding(
  options: ApplicationControllerOptions,
): Promise<{ sharding: ClusterSharding; keeper: ShardKeeper | undefined }> {
  const { client, settings, logger = silentLogger } = options;
  const {
    shard,
    replicas = 1,
    algorithm = 'legacy',
    dynamic,
    hostname = osHostname(),
  } = options.sharding ?? {};
  if (!dynamic) {
    const sharding = { shard: staticShard(shard, replicas, hostname, logger), replicas, algorithm, logger };
    return { sharding: new ClusterSharding(sharding), keeper: undefined };
  }
  const { namespace } = settings.store;
  const keeper = new ShardKeeper({ client, namespace, hostname, shard, logger, ...dynamic });
  const claim = await keeper.claim();
  return { sharding: new ClusterSharding({ ...claim, algorithm, logger }), keeper };
}

/** The number of one of the controllers of a StatefulSet. */
function staticShard(shard: number | undefined, replicas: number, hostname: string, logger: Logger): number {
  if (replicas <= 1) return 0;
  const number = shard ?? shardOfHostname(hostname);
  if (number <= replicas) return number;
  logger.warn(`Shard number ${number} is greater than the number of replicas ${replicas}. Defaulting to 0`);
  return 0;
}

/** Leaves the defaults to properties that are present but `undefined`. */
const withoutUndefined = <T extends object>(object: T): T =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as T;
