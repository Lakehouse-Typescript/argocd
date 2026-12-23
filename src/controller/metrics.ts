/** The metrics of the application controller, with the names of the original. */
import { hostname as osHostname } from 'node:os';
import type { Application, Cluster, OperationState } from '../api/types.ts';
import { projectOf, sourceOf } from '../application/index.ts';
import type { RedisMetrics } from '../cache/redis.ts';
import type { WriteCommand } from '../cluster/apply.ts';
import type { ClusterCacheStatus } from '../cluster/cache.ts';
import type { SentRequest } from '../cluster/client.ts';
import { errorMessage } from '../errors.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { type Logger, silentLogger } from '../log.ts';
import { describeRequest, KubeClientMetrics } from '../metrics/kube-client.ts';
import { type MetricInfo, MetricsRegistry, metricLabels, type Sample } from '../metrics/registry.ts';
import { WorkQueueMetrics } from '../metrics/work-queue.ts';
import { isAutoSyncEnabled } from './auto-sync.ts';
import type { ControllerMetrics } from './ports.ts';

const RECONCILE_BUCKETS: readonly number[] = [0.25, 0.5, 1, 2, 4, 8, 16];
const REDIS_BUCKETS: readonly number[] = [0.01, 0.05, 0.1, 0.25, 0.5, 1];
const COMPONENT = 'argocd-application-controller';
const APPLICATION_LABELS = ['namespace', 'name', 'project'];

/** Where the metrics about applications and clusters come from. */
export interface MetricsSources {
  /** The applications that this controller looks after. */
  applications(): Iterable<Application>;
  /** The server of the cluster of an application. Throws when it cannot be found. */
  serverOf(application: Application): string;
  /** The caches of all clusters. */
  statuses(): readonly ClusterCacheStatus[];
  clusters(): readonly Cluster[];
}

/** Options of {@link ControllerMetricsRecorder}. */
export interface ControllerMetricsOptions {
  /** Version of this program, for `argocd_info`. */
  version: string;
  /** Labels of applications to show in `argocd_app_labels`. */
  applicationLabels?: readonly string[] | undefined;
  /** Types of conditions to show in `argocd_app_condition`. */
  applicationConditions?: readonly string[] | undefined;
  /** Labels of clusters to show in `argocd_cluster_labels`. */
  clusterLabels?: readonly string[] | undefined;
  hostname?: string | undefined;
  logger?: Logger | undefined;
}

const labelsOf = ({ metadata, spec }: Application): string[] => [
  metadata.namespace ?? '',
  metadata.name ?? '',
  projectOf({ spec }),
];

const isDryRun = ({ operation }: Application): string => String(operation?.sync?.dryRun === true);

/** Counts what the controller does. */
export class ControllerMetricsRecorder implements ControllerMetrics, RedisMetrics {
  readonly registry = new MetricsRegistry();
  readonly queues = new WorkQueueMetrics(this.registry);
  /** For the clients of all clusters. */
  readonly clients = new KubeClientMetrics(this.registry);
  readonly #options: ControllerMetricsOptions;
  readonly #hostname: string;
  readonly #logger: Logger;

  readonly #syncs = this.registry.counter({
    name: 'argocd_app_sync_total',
    help: 'Number of application syncs.',
    labels: [...APPLICATION_LABELS, 'dest_server', 'phase', 'dry_run'],
  });
  readonly #syncDuration = this.registry.counter({
    name: 'argocd_app_sync_duration_seconds_total',
    help: 'Application sync performance in seconds total.',
    labels: [...APPLICATION_LABELS, 'dest_server'],
  });
  readonly #requests = this.registry.counter({
    name: 'argocd_app_k8s_request_total',
    help: 'Number of kubernetes requests executed during application reconciliation.',
    labels: [
      ...APPLICATION_LABELS,
      'server',
      'response_code',
      'verb',
      'resource_kind',
      'resource_namespace',
      'dry_run',
    ],
  });
  readonly #commands = this.registry.counter({
    name: 'argocd_kubectl_exec_total',
    help: 'Number of kubectl executions',
    labels: ['hostname', 'command'],
  });
  readonly #pendingCommands = this.registry.gauge({
    name: 'argocd_kubectl_exec_pending',
    help: 'Number of pending kubectl executions',
    labels: ['hostname', 'command'],
  });
  readonly #reconciliations = this.registry.histogram(
    {
      name: 'argocd_app_reconcile',
      help: 'Application reconciliation performance in seconds.',
      labels: ['namespace', 'dest_server'],
    },
    RECONCILE_BUCKETS,
  );
  readonly #clusterEvents = this.registry.counter({
    name: 'argocd_cluster_events_total',
    help: 'Number of processes k8s resource events.',
    labels: ['server', 'group', 'kind'],
  });
  readonly #redisRequests = this.registry.counter({
    name: 'argocd_redis_request_total',
    help: 'Number of redis requests executed during application reconciliation.',
    labels: ['hostname', 'initiator', 'command', 'failed'],
  });
  readonly #redisDuration = this.registry.histogram(
    {
      name: 'argocd_redis_request_duration',
      help: 'Redis requests duration.',
      labels: ['hostname', 'initiator'],
    },
    REDIS_BUCKETS,
  );
  readonly #orphans = this.registry.gauge({
    name: 'argocd_app_orphaned_resources_count',
    help: 'Number of orphaned resources per application',
    labels: APPLICATION_LABELS,
  });
  readonly #eventsDuration = this.registry.histogram(
    {
      name: 'argocd_resource_events_processing',
      help: 'Time to process resource events in seconds.',
      labels: ['server'],
    },
    RECONCILE_BUCKETS,
  );
  readonly #eventsNumber = this.registry.gauge({
    name: 'argocd_resource_events_processed_in_batch',
    help: 'Number of resource events processed in batch',
    labels: ['server'],
  });

  constructor(options: ControllerMetricsOptions) {
    this.#options = options;
    this.#hostname = options.hostname ?? osHostname();
    this.#logger = options.logger ?? silentLogger;
    this.registry.collector(
      { name: 'argocd_info', help: 'ArgoCD version information', labels: ['version'] },
      () => [{ labels: [options.version], value: 1 }],
    );
  }

  /** Forgets everything that was counted, so that applications and clusters that are long gone take no memory. */
  expire(): void {
    this.#logger.info('Resetting metrics because of their expiration');
    for (const metric of [
      this.#syncs,
      this.#syncDuration,
      this.#requests,
      this.#commands,
      this.#reconciliations,
      this.#clusterEvents,
      this.#redisRequests,
      this.#redisDuration,
      this.#orphans,
      this.#eventsDuration,
      this.#eventsNumber,
    ])
      metric.reset();
    this.clients.reset();
  }

  countOperation(application: Application, server: string, state: OperationState): void {
    const labels = [...labelsOf(application), server];
    this.#syncs.add([...labels, state.phase, isDryRun(application)]);
    if (state.finishedAt)
      this.#syncDuration.add(
        labels,
        Math.max(0, (Date.parse(state.finishedAt) - Date.parse(state.startedAt)) / 1000),
      );
  }

  countReconciliation({ metadata }: Application, server: string, milliseconds: number): void {
    this.#reconciliations.observe([metadata.namespace ?? '', server], milliseconds / 1000);
  }

  setOrphanedResources(application: Application, count: number): void {
    this.#orphans.set(labelsOf(application), count);
  }

  /** Drops the values that stand for the current state of an application, when it is gone. */
  forget(application: Application): void {
    const [namespace, name] = labelsOf(application);
    this.#orphans.delete((labels) => labels[0] === namespace && labels[1] === name);
  }

  /** Counts a request that was sent to a cluster because of an application. */
  countRequest(application: Application, server: string, request: SentRequest): void {
    const { verb, kind, namespace } = describeRequest(request);
    this.#requests.add([
      ...labelsOf(application),
      server,
      String(request.statusCode),
      verb,
      kind,
      namespace,
      isDryRun(application),
    ]);
  }

  /** Counts a write that would be a call of `kubectl` in the original. */
  countCommand(command: WriteCommand): void {
    this.#commands.add([this.#hostname, command]);
  }

  /** Adds to the number of writes that run at the moment. */
  addPendingCommand(command: WriteCommand, amount: 1 | -1): void {
    this.#pendingCommands.add([this.#hostname, command], amount);
  }

  countClusterEvent(server: string, group: string, kind: string): void {
    this.#clusterEvents.add([server, group, kind]);
  }

  observeClusterEvents(server: string, milliseconds: number, count: number): void {
    this.#eventsDuration.observe([server], milliseconds / 1000);
    this.#eventsNumber.set([server], count);
  }

  redisRequest(command: string, isFailed: boolean, milliseconds: number): void {
    this.#redisRequests.add([this.#hostname, COMPONENT, command, String(isFailed)]);
    this.#redisDuration.observe([this.#hostname, COMPONENT], milliseconds / 1000);
  }

  /** Adds the metrics that show the current state of applications and clusters. */
  observe(sources: MetricsSources): void {
    this.#observeApplications(sources);
    this.#observeClusters(sources);
  }

  #observeApplications({ applications, serverOf }: MetricsSources): void {
    const { applicationLabels = [], applicationConditions = [] } = this.#options;
    const collect = (
      name: string,
      help: string,
      moreLabels: readonly string[],
      samples: (application: Application) => Iterable<Sample>,
    ): void =>
      this.registry.collector({ name, help, labels: [...APPLICATION_LABELS, ...moreLabels] }, function* () {
        for (const application of applications()) yield* samples(application);
      });

    collect('argocd_app_info', 'Information about application.', INFO_LABELS, (application) => {
      let server = '';
      try {
        server = serverOf(application);
      } catch (error) {
        this.#logger.warn(
          `Failed to get destination cluster for application ${application.metadata.name}: ${errorMessage(error)}`,
        );
      }
      return [{ labels: [...labelsOf(application), ...infoOf(application, server)], value: 1 }];
    });
    if (applicationLabels.length > 0)
      collect(
        'argocd_app_labels',
        'Argo Application labels converted to Prometheus labels',
        metricLabels('label', applicationLabels),
        (application) => {
          const { labels = {} } = application.metadata;
          const values = applicationLabels.map((name) => labels[name] ?? '');
          return [{ labels: [...labelsOf(application), ...values], value: 1 }];
        },
      );
    if (applicationConditions.length > 0)
      collect(
        'argocd_app_condition',
        'Report application conditions.',
        ['condition'],
        function* (application) {
          const { conditions = [] } = application.status ?? {};
          for (const wanted of new Set(applicationConditions)) {
            const value = conditions.filter(({ type }) => type === wanted).length;
            if (value > 0) yield { labels: [...labelsOf(application), wanted], value };
          }
        },
      );
  }

  #observeClusters({ statuses, clusters }: MetricsSources): void {
    const { clusterLabels = [] } = this.#options;
    const collect = (
      info: Omit<MetricInfo, 'labels'>,
      moreLabels: readonly string[],
      sample: (status: ClusterCacheStatus, cluster: Cluster) => { labels?: readonly string[]; value: number },
    ): void =>
      this.registry.collector({ ...info, labels: ['server', ...moreLabels] }, function* () {
        const byServer = new Map(clusters().map((cluster) => [cluster.server, cluster]));
        for (const status of statuses()) {
          const cluster = byServer.get(status.server);
          if (!cluster) continue; // It is about to be forgotten.
          const { labels = [], value } = sample(status, cluster);
          yield { labels: [status.server, ...labels], value };
        }
      });

    collect(
      { name: 'argocd_cluster_info', help: 'Information about cluster.' },
      ['k8s_version', 'name'],
      ({ serverVersion }, { name = '' }) => ({ labels: [serverVersion, name], value: 1 }),
    );
    collect(
      {
        name: 'argocd_cluster_api_resource_objects',
        help: 'Number of k8s resource objects in the cache.',
      },
      [],
      ({ resourcesCount }) => ({ value: resourcesCount }),
    );
    collect(
      { name: 'argocd_cluster_api_resources', help: 'Number of monitored kubernetes API resources.' },
      [],
      ({ apisCount }) => ({ value: apisCount }),
    );
    collect(
      { name: 'argocd_cluster_cache_age_seconds', help: 'Cluster cache age in seconds.' },
      [],
      ({ lastSyncTime }) => ({
        value: lastSyncTime ? Math.trunc((Date.now() - lastSyncTime.getTime()) / 1000) : -1,
      }),
    );
    collect(
      {
        name: 'argocd_cluster_connection_status',
        help: 'The k8s cluster current connection status.',
      },
      ['k8s_version'],
      ({ serverVersion, syncError }) => ({ labels: [serverVersion], value: syncError ? 0 : 1 }),
    );
    if (clusterLabels.length > 0)
      collect(
        { name: 'argocd_cluster_labels', help: 'Argo Cluster labels converted to Prometheus labels' },
        ['name', ...metricLabels('label', clusterLabels)],
        (_status, { name = '', labels = {} }) => ({
          labels: [name, ...clusterLabels.map((label) => labels[label] ?? '')],
          value: 1,
        }),
      );
  }
}

const INFO_LABELS = [
  'autosync_enabled',
  'repo',
  'dest_server',
  'dest_namespace',
  'sync_status',
  'health_status',
  'hydrator_status',
  'operation',
  'phase',
];

function infoOf(application: Application, server: string): string[] {
  const { metadata, spec, status, operation } = application;
  const current = metadata.deletionTimestamp ? 'delete' : operation?.sync ? 'sync' : '';
  const hydration = status?.sourceHydrator?.currentOperation?.phase || 'Unknown';
  return [
    String(isAutoSyncEnabled(application)),
    normalizeGitUrl(sourceOf(spec).repoURL ?? ''),
    server,
    spec.destination.namespace ?? '',
    status?.sync?.status || 'Unknown',
    status?.health?.status || 'Unknown',
    spec.sourceHydrator ? hydration : '',
    current,
    status?.operationState?.phase ?? '',
  ];
}
