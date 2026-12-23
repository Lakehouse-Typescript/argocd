/** The program `argocd-application-controller`: compares applications with their clusters and syncs them. */
import type { Cli } from '../cli/cli.ts';
import { kubeFlags } from '../cli/kube-flags.ts';
import { bool, duration, type FlagValues, int, int64, text, textList } from '../cli/parser/flags.ts';
import { cacheSettingsFromEnv, clientOptionsFromEnv } from '../cluster/cache-settings.ts';
import { connectCommitServer } from '../commit/remote.ts';
import { ApplicationController, type ShardingOptions } from '../controller/controller.ts';
import { ControllerMetricsRecorder } from '../controller/metrics.ts';
import { SHARDING_ALGORITHMS } from '../controller/sharding.ts';
import { EnvironmentReader } from '../env.ts';
import { processMetrics } from '../metrics/process.ts';
import { SERVER_VERSION, userAgent } from '../version.ts';
import { openProgramCache } from './cache.ts';
import { openHomeCluster, openSettings } from './cluster.ts';
import {
  appStateFlags,
  durationFrom,
  eventFlags,
  logFlags,
  milliseconds,
  number,
  rateLimit,
  redisFlags,
  repoServerFlags,
  secondsFrom,
  switchFrom,
  tracingFlags,
} from './flags.ts';
import { logStart, program, serviceCommand } from './program.ts';
import { openRepoServer } from './repo-connection.ts';
import { warnAboutTracing } from './tracing.ts';

const PREFIX = 'ARGOCD_APPLICATION_CONTROLLER';
const NAME = 'argocd-application-controller';

const MILLISECOND_NS = 1_000_000;
const DAY_NS = 24 * 3_600_000 * MILLISECOND_NS;

const flags = (read: EnvironmentReader) => {
  const variable = (name: string): string => `${PREFIX}_${name}`;
  const count = (name: string, fallback: number, usage: string, minimum = 0) =>
    int({ usage, default: read.integer(variable(name), fallback, minimum) });
  const list = (name: string, usage: string) => textList({ usage, default: [...read.list(variable(name))] });
  const delay = (name: string, fallback: number, minimum: number, usage: string) =>
    duration({ usage, default: BigInt(read.integer(name, fallback, minimum, DAY_NS)) });
  return {
    ...kubeFlags,
    'app-resync': secondsFrom(
      read,
      'ARGOCD_RECONCILIATION_TIMEOUT',
      120,
      'Time period in seconds for application resync.',
    ),
    'app-hard-resync': secondsFrom(
      read,
      'ARGOCD_HARD_RECONCILIATION_TIMEOUT',
      0,
      'Time period in seconds for application hard resync.',
    ),
    'app-resync-jitter': secondsFrom(
      read,
      'ARGOCD_RECONCILIATION_JITTER',
      60,
      'Maximum time period in seconds to add as a delay jitter for application resync.',
    ),
    'repo-error-grace-period-seconds': secondsFrom(
      read,
      'ARGOCD_REPO_ERROR_GRACE_PERIOD_SECONDS',
      180,
      'Grace period in seconds for ignoring consecutive errors while communicating with repo server.',
    ),
    ...repoServerFlags(read, 'APPLICATION_CONTROLLER', {
      address: 'Repo server address.',
      plaintext: 'Disable TLS on connections to repo server',
      strictTls: 'Whether to use strict validation of the TLS cert presented by the repo server',
    }),
    'commit-server': text({
      usage: 'Commit server address.',
      default: read.text(variable('COMMIT_SERVER'), 'argocd-commit-server:8086'),
    }),
    'status-processors': count('STATUS_PROCESSORS', 20, 'Number of application status processors'),
    'operation-processors': count('OPERATION_PROCESSORS', 10, 'Number of application operation processors'),
    'hydration-processors': count(
      'HYDRATION_PROCESSORS',
      5,
      'Number of manifest hydration processors (only relevant when the Source Hydrator is enabled)',
      1,
    ),
    ...logFlags(read, PREFIX),
    gloglevel: int({ usage: 'Set the glog logging level' }),
    'metrics-port': int({ usage: 'Start metrics server on given port', default: 8082 }),
    'metrics-cache-expiration': durationFrom(
      read,
      variable('METRICS_CACHE_EXPIRATION'),
      0,
      'Prometheus metrics cache expiration (disabled  by default. e.g. 24h0m0s)',
    ),
    'self-heal-timeout-seconds': count(
      'SELF_HEAL_TIMEOUT_SECONDS',
      0,
      'Specifies timeout between application self heal attempts',
    ),
    'self-heal-backoff-timeout-seconds': count(
      'SELF_HEAL_BACKOFF_TIMEOUT_SECONDS',
      2,
      'Specifies initial timeout of exponential backoff between self heal attempts',
    ),
    'self-heal-backoff-factor': count(
      'SELF_HEAL_BACKOFF_FACTOR',
      3,
      'Specifies factor of exponential timeout between application self heal attempts',
    ),
    'self-heal-backoff-cap-seconds': count(
      'SELF_HEAL_BACKOFF_CAP_SECONDS',
      300,
      'Specifies max timeout of exponential backoff between application self heal attempts',
    ),
    'self-heal-backoff-cooldown-seconds': int({
      usage: 'Specifies period of time the app needs to stay synced before the self heal backoff can reset',
      default: read.integer(variable('SELF_HEAL_BACKOFF_COOLDOWN_SECONDS'), 330),
      deprecated: 'This flag is deprecated and has no effect.',
    }),
    'sync-timeout': count(
      'SYNC_TIMEOUT',
      0,
      'Specifies the timeout after which a sync would be terminated. 0 means no timeout (default 0).',
    ),
    'kubectl-parallelism-limit': int64({
      usage:
        'Maximum number of concurrent cluster operations during sync. Any value less than 1 means no limit.',
      default: read.integer(variable('KUBECTL_PARALLELISM_LIMIT'), 20, 0, Number.MAX_SAFE_INTEGER),
    }),
    'metrics-application-labels': list(
      'METRICS_APPLICATION_LABELS',
      'List of Application labels that will be added to the argocd_app_labels metric',
    ),
    'metrics-application-conditions': list(
      'METRICS_APPLICATION_CONDITIONS',
      'List of Application conditions that will be added to the argocd_app_condition metric',
    ),
    'metrics-cluster-labels': list(
      'METRICS_CLUSTER_LABELS',
      'List of Cluster labels that will be added to the argocd_cluster_labels metric',
    ),
    ...tracingFlags(read, PREFIX),
    'application-namespaces': textList({
      usage: 'List of additional namespaces that applications are allowed to be reconciled from',
      default: [...read.list('ARGOCD_APPLICATION_NAMESPACES')],
    }),
    'persist-resource-health': switchFrom(
      read,
      variable('PERSIST_RESOURCE_HEALTH'),
      'Enables storing the managed resources health in the Application CRD',
    ),
    'sharding-method': text({
      usage:
        'Enables choice of sharding method. Supported sharding methods are : [legacy, round-robin, consistent-hashing] ',
      default: read.text('ARGOCD_CONTROLLER_SHARDING_ALGORITHM', 'legacy'),
    }),
    'wq-bucket-size': int64({
      usage: 'Set Workqueue Rate Limiter Bucket Size, default 500',
      default: read.integer('WORKQUEUE_BUCKET_SIZE', 500, 1, Number.MAX_SAFE_INTEGER),
    }),
    'wq-bucket-qps': number({
      usage:
        'Set Workqueue Rate Limiter Bucket QPS, default set to MaxFloat64 which disables the bucket limiter',
      default: read.number('WORKQUEUE_BUCKET_QPS', Number.MAX_VALUE, 1),
    }),
    'wq-cooldown-ns': delay(
      'WORKQUEUE_FAILURE_COOLDOWN_NS',
      0,
      0,
      'Set Workqueue Per Item Rate Limiter Cooldown duration in ns, default 0(per item rate limiter disabled)',
    ),
    'wq-basedelay-ns': delay(
      'WORKQUEUE_BASE_DELAY_NS',
      MILLISECOND_NS,
      1,
      'Set Workqueue Per Item Rate Limiter Base Delay duration in nanoseconds, default 1000000 (1ms)',
    ),
    'wq-maxdelay-ns': delay(
      'WORKQUEUE_MAX_DELAY_NS',
      1000 * MILLISECOND_NS,
      MILLISECOND_NS,
      'Set Workqueue Per Item Rate Limiter Max Delay duration in nanoseconds, default 1000000000 (1s)',
    ),
    'wq-backoff-factor': number({
      usage: 'Set Workqueue Per Item Rate Limiter Backoff Factor, default is 1.5',
      default: read.number('WORKQUEUE_BACKOFF_FACTOR', 1.5),
    }),
    'dynamic-cluster-distribution-enabled': switchFrom(
      read,
      'ARGOCD_ENABLE_DYNAMIC_CLUSTER_DISTRIBUTION',
      'Enables dynamic cluster distribution.',
    ),
    'server-side-diff-enabled': switchFrom(
      read,
      variable('SERVER_SIDE_DIFF'),
      'Feature flag to enable ServerSide diff. Default ("false")',
    ),
    'ignore-normalizer-jq-execution-timeout-seconds': durationFrom(
      read,
      'ARGOCD_IGNORE_NORMALIZER_JQ_TIMEOUT',
      0,
      'Set ignore normalizer JQ execution timeout',
    ),
    ...eventFlags(read),
    'hydrator-enabled': bool({
      usage: 'Feature flag to enable Hydrator. Default ("false")',
      default: read.boolean('ARGOCD_HYDRATOR_ENABLED', false),
    }),
    ...redisFlags(read),
    ...appStateFlags(read),
  };
};

type Options = FlagValues<ReturnType<typeof flags>>;

async function start(cli: Cli, options: Options): Promise<undefined> {
  const { env, log: logger } = cli;
  const metrics = new ControllerMetricsRecorder({
    version: SERVER_VERSION,
    applicationLabels: options['metrics-application-labels'],
    applicationConditions: options['metrics-application-conditions'],
    clusterLabels: options['metrics-cluster-labels'],
    logger,
  });
  processMetrics(metrics.registry);
  const home = openHomeCluster(cli, NAME, metrics.clients);
  logStart(cli, 'ArgoCD Application Controller', { namespace: home.namespace });
  warnAboutTracing(cli, options);
  const repoService = await openRepoServer(cli, 'controller', options);
  const cache = cli.use(await openProgramCache(cli, options, { metrics, isTwoLevel: true }));
  const { settings, database } = await openSettings(cli, home);
  const commitService = options['hydrator-enabled']
    ? cli.use(connectCommitServer({ address: options['commit-server'], tls: false }))
    : undefined;
  const { 'metrics-cache-expiration': expiration } = options;
  cli.use(
    await ApplicationController.start({
      client: home.client,
      settings,
      database,
      repoService,
      commitService,
      cache: cache.appState,
      applicationNamespaces: options['application-namespaces'],
      sharding: shardingOf(cli, options),
      tuning: {
        ...tuningOf(cli, options),
        clusterCache: cacheSettingsFromEnv(env, logger),
        clusterClient: { ...clientOptionsFromEnv(env, logger), userAgent: userAgent(NAME) },
      },
      eventReasons: options['enable-k8s-event'],
      metrics,
      metricsPort: options['metrics-port'],
      ...(expiration > 0n && { metricsExpirationMs: milliseconds(expiration) }),
      logger,
    }),
  );
}

function tuningOf(cli: Cli, options: Options) {
  const seconds = (name: keyof Options): number => Number(options[name]) * 1000;
  const backoffMs = seconds('self-heal-backoff-timeout-seconds');
  const jqTimeout = options['ignore-normalizer-jq-execution-timeout-seconds'];
  const waveDelay = cli.env['ARGOCD_SYNC_WAVE_DELAY'] ?? '';
  return {
    resyncMs: seconds('app-resync'),
    resyncJitterMs: seconds('app-resync-jitter'),
    hardResyncMs: seconds('app-hard-resync'),
    repoErrorGraceMs: seconds('repo-error-grace-period-seconds'),
    selfHeal:
      backoffMs === 0
        ? seconds('self-heal-timeout-seconds')
        : {
            initialMs: backoffMs,
            factor: options['self-heal-backoff-factor'],
            maxMs: seconds('self-heal-backoff-cap-seconds'),
          },
    syncTimeoutMs: seconds('sync-timeout'),
    ...(/^[+-]?\d+$/.test(waveDelay) && { waveDelayMs: Math.max(0, Number(waveDelay)) * 1000 }),
    statusWorkers: options['status-processors'],
    operationWorkers: options['operation-processors'],
    hydrationWorkers: options['hydration-processors'],
    maxWrites: Math.max(0, Number(options['kubectl-parallelism-limit'])),
    serverSideDiff: options['server-side-diff-enabled'],
    persistResourceHealth: options['persist-resource-health'],
    ...(jqTimeout > 0n && { jqTimeoutMs: milliseconds(jqTimeout) }),
    queueLimits: {
      bucketSize: Number(options['wq-bucket-size']),
      bucketQps: rateLimit(options['wq-bucket-qps']),
      failureCooldownMs: milliseconds(options['wq-cooldown-ns']),
      baseDelayMs: milliseconds(options['wq-basedelay-ns']),
      maxDelayMs: milliseconds(options['wq-maxdelay-ns']),
      backoffFactor: options['wq-backoff-factor'],
    },
  };
}

function shardingOf(cli: Cli, options: Options): ShardingOptions {
  const read = new EnvironmentReader(cli.env, cli.log);
  const method = options['sharding-method'];
  const algorithm = SHARDING_ALGORITHMS.find((name) => name === method);
  if (algorithm === undefined)
    cli.log.warn(`distribution type ${method} is not supported, defaulting to legacy`);
  const shard = read.integer('ARGOCD_CONTROLLER_SHARD', -1, -(2 ** 31 - 1));
  const common = { algorithm: algorithm ?? 'legacy', ...(shard >= 0 && { shard }) };
  if (!options['dynamic-cluster-distribution-enabled'])
    return { ...common, replicas: Math.max(1, read.integer('ARGOCD_CONTROLLER_REPLICAS', 0)) };
  return {
    ...common,
    dynamic: {
      deployment: read.text('ARGOCD_APPLICATION_CONTROLLER_NAME', NAME),
      heartbeatMs: read.integer('ARGOCD_CONTROLLER_HEARTBEAT_TIME', 10, 10, 60) * 1000,
    },
  };
}

export const applicationControllerProgram = program(
  serviceCommand({
    name: NAME,
    short: 'Run ArgoCD Application Controller',
    long: 'ArgoCD application controller is a Kubernetes controller that continuously monitors running applications and compares the current, live state against the desired target state (as specified in the repo). This command runs Application Controller in the foreground.  It can be configured by following options.',
    flags,
    start,
  }),
);
