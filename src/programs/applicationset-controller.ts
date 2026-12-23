/** The program `argocd-applicationset-controller`: makes applications from ApplicationSets. */
import { ApplicationSetController, WebhookHandler, WebhookServer } from '../applicationset/index.ts';
import type { Cli } from '../cli/cli.ts';
import { kubeFlags } from '../cli/kube-flags.ts';
import { bool, duration, type FlagValues, int, int64, text, textList } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { ControllerClientMetrics } from '../metrics/controller-runtime.ts';
import { processMetrics } from '../metrics/process.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { MetricsServer } from '../metrics/server.ts';
import { openHomeCluster, openSettings } from './cluster.ts';
import {
  durationFrom,
  logFlags,
  milliseconds,
  number,
  type RepoServerOptions,
  rateLimit,
  repoServerFlags,
  switchFrom,
} from './flags.ts';
import { logStart, program, type RunningService, serviceCommand } from './program.ts';
import { openRepoServer } from './repo-connection.ts';

const NAME = 'argocd-applicationset-controller';
const COMPONENT = 'APPLICATIONSET_CONTROLLER';
const PREFIX = `ARGOCD_${COMPONENT}`;

const MILLISECOND_NS = 1_000_000;
const HOUR_MS = 3_600_000;
const DAY_NS = 24 * HOUR_MS * MILLISECOND_NS;

const flags = (read: EnvironmentReader) => {
  const variable = (name: string): string => `${PREFIX}_${name}`;
  const textFrom = (name: string, usage: string) => text({ usage, default: read.text(variable(name)) });
  const list = (name: string, usage: string) => textList({ usage, default: [...read.list(variable(name))] });
  const on = (name: string, usage: string) => switchFrom(read, variable(name), usage);
  const count = (name: string, fallback: number, [minimum, maximum]: [number, number?], usage: string) =>
    int({ usage, default: read.integer(variable(name), fallback, minimum, maximum) });
  const delay = (name: string, fallback: number, minimum: number, usage: string) =>
    duration({ usage, default: BigInt(read.integer(variable(name), fallback, minimum, DAY_NS)) });
  const { 'repo-server': repoServer, ...connection } = repoServerFlags(read, COMPONENT, {
    address: 'Argo CD repo server address',
    plaintext: 'Disable TLS on connections to repo server',
    strictTls: 'Whether to use strict validation of the TLS cert presented by the repo server',
  });
  return {
    ...kubeFlags,
    'metrics-addr': text({ usage: 'The address the metric endpoint binds to.', default: ':8080' }),
    'probe-addr': text({ usage: 'The address the probe endpoint binds to.', default: ':8081' }),
    'webhook-addr': text({ usage: 'The address the webhook endpoint binds to.', default: ':7000' }),
    'enable-leader-election': on(
      'ENABLE_LEADER_ELECTION',
      'Enable leader election for controller manager. Enabling this will ensure there is only one active controller manager.',
    ),
    'applicationset-namespaces': list('NAMESPACES', 'Argo CD applicationset namespaces'),
    'argocd-repo-server': repoServer,
    ...connection,
    policy: textFrom(
      'POLICY',
      "Modify how application is synced between the generator and the cluster. Default is '' (empty), which means AppSets default to 'sync', but they may override that default. Setting an explicit value prevents AppSet-level overrides, unless --allow-policy-override is enabled. Explicit options are: 'sync' (create & update & delete), 'create-only', 'create-update' (no deletion), 'create-delete' (no update)",
    ),
    'enable-policy-override': bool({
      usage:
        "For security reason if 'policy' is set, it is not possible to override it at applicationSet level. 'allow-policy-override' allows user to define their own policy",
      default: read.boolean(variable('ENABLE_POLICY_OVERRIDE'), read.text(variable('POLICY')) === ''),
    }),
    debug: on('DEBUG', 'Print debug logs. Takes precedence over loglevel'),
    ...logFlags(read, PREFIX),
    'allowed-scm-providers': list(
      'ALLOWED_SCM_PROVIDERS',
      'The list of allowed custom SCM provider API URLs. This restriction does not apply to SCM or PR generators which do not accept a custom API URL. (Default: Empty = all)',
    ),
    'enable-scm-providers': bool({
      usage:
        'Enable retrieving information from SCM providers, used by the SCM and PR generators (Default: true)',
      default: read.boolean(variable('ENABLE_SCM_PROVIDERS'), true),
    }),
    'dry-run': on('DRY_RUN', 'Enable dry run mode'),
    'token-ref-strict-mode': on(
      'TOKENREF_STRICT_MODE',
      'Set to true to require secrets referenced by SCM providers to have the argocd.argoproj.io/secret-type=scm-creds label set (Default: false)',
    ),
    'enable-progressive-syncs': on(
      'ENABLE_PROGRESSIVE_SYNCS',
      'Enable use of the experimental progressive syncs feature.',
    ),
    'refresh-grace-period-seconds': count(
      'REFRESH_GRACE_PERIOD_SECONDS',
      30,
      [0, Number.MAX_SAFE_INTEGER],
      'The minimum grace period before a progressive sync may start refreshing outdated applications',
    ),
    'enable-new-git-file-globbing': on(
      'ENABLE_NEW_GIT_FILE_GLOBBING',
      'Enable new globbing in Git files generator.',
    ),
    'concurrent-reconciliations': count(
      'CONCURRENT_RECONCILIATIONS',
      10,
      [1, Number.MAX_SAFE_INTEGER],
      'Max concurrent reconciliations limit for the controller',
    ),
    'scm-root-ca-path': textFrom('SCM_ROOT_CA_PATH', 'Provide Root CA Path for self-signed TLS Certificates'),
    'scm-proxy-url': textFrom(
      'SCM_PROXY_URL',
      'HTTP/HTTPS proxy URL for outbound SCM provider API requests (GitHub, GitLab, etc.). Does NOT affect Kubernetes API server connectivity — use --proxy-url (kubectl flag) for that.',
    ),
    'scm-no-proxy': textFrom(
      'SCM_NO_PROXY',
      'Comma-separated list of hosts that should bypass the --scm-proxy-url proxy.',
    ),
    'preserved-annotations': list(
      'GLOBAL_PRESERVED_ANNOTATIONS',
      'Sets global preserved field values for annotations',
    ),
    'preserved-labels': list('GLOBAL_PRESERVED_LABELS', 'Sets global preserved field values for labels'),
    'webhook-parallelism-limit': count(
      'WEBHOOK_PARALLELISM_LIMIT',
      50,
      [1, 1000],
      'Number of webhook requests processed concurrently',
    ),
    'metrics-applicationset-labels': textList({
      usage: 'List of Application labels that will be added to the argocd_applicationset_labels metric',
    }),
    'enable-github-api-metrics': on(
      'ENABLE_GITHUB_API_METRICS',
      'Enable GitHub API metrics for generators that use the GitHub API',
    ),
    'max-resources-status-count': count(
      'MAX_RESOURCES_STATUS_COUNT',
      5000,
      [0, Number.MAX_SAFE_INTEGER],
      'Max number of resources stored in appset status.',
    ),
    'cache-sync-period': durationFrom(
      read,
      variable('CACHE_SYNC_PERIOD'),
      10 * HOUR_MS,
      'Period at which the manager client cache is forcefully resynced with the Kubernetes API server. 0 disables periodic resync.',
      24 * HOUR_MS,
    ),
    'concurrent-application-updates': count(
      'CONCURRENT_APPLICATION_UPDATES',
      1,
      [1, 200],
      'Number of concurrent Application create/update/delete operations per ApplicationSet reconcile.',
    ),
    'wq-bucket-size': int64({
      usage: 'Set Workqueue Rate Limiter Bucket Size, default 500',
      default: read.integer(variable('WORKQUEUE_BUCKET_SIZE'), 500, 1, Number.MAX_SAFE_INTEGER),
    }),
    'wq-bucket-qps': number({
      usage:
        'Set Workqueue Rate Limiter Bucket QPS, default set to MaxFloat64 which disables the bucket limiter',
      default: read.number(variable('WORKQUEUE_BUCKET_QPS'), Number.MAX_VALUE, 1),
    }),
    'wq-cooldown': delay(
      'WORKQUEUE_FAILURE_COOLDOWN_NS',
      0,
      0,
      'Set Workqueue Per Item Rate Limiter Cooldown duration, default 0 (per item rate limiter disabled)',
    ),
    'wq-basedelay': delay(
      'WORKQUEUE_BASE_DELAY_NS',
      MILLISECOND_NS,
      1,
      'Set Workqueue Per Item Rate Limiter Base Delay duration, default 1ms',
    ),
    'wq-maxdelay': delay(
      'WORKQUEUE_MAX_DELAY_NS',
      1_000_000 * MILLISECOND_NS,
      MILLISECOND_NS,
      'Set Workqueue Per Item Rate Limiter Max Delay duration, default 16m40s (matches controller-runtime default)',
    ),
    'wq-backoff-factor': number({
      usage: 'Set Workqueue Per Item Rate Limiter Backoff Factor, default is 1.5',
      default: read.number(variable('WORKQUEUE_BACKOFF_FACTOR'), 1.5, 1, 100),
    }),
  };
};

type Options = FlagValues<ReturnType<typeof flags>>;

async function start(cli: Cli, options: Options): Promise<RunningService> {
  const { env, log: logger } = cli;
  const metrics = new MetricsRegistry();
  const home = openHomeCluster(cli, NAME, new ControllerClientMetrics(metrics));
  logStart(cli, 'ArgoCD ApplicationSet Controller', { namespace: home.namespace });
  if (options.debug) logger.setLevel('debug');
  const connection: RepoServerOptions = { ...options, 'repo-server': options['argocd-repo-server'] };
  processMetrics(metrics);
  const metricsAddress = listenAddress('metrics-addr', options['metrics-addr']);
  if (metricsAddress) cli.use(await MetricsServer.start({ ...metricsAddress, registry: metrics, logger }));
  let controller: ApplicationSetController | undefined;
  const checkReady = (): void => {
    if (!controller?.isReady)
      throw new ArgoError('UNAVAILABLE', 'the controller has not read all objects yet');
  };
  const probeAddress = listenAddress('probe-addr', options['probe-addr']);
  if (probeAddress) cli.use(await MetricsServer.start({ ...probeAddress, checkReady, logger }));

  const repositories = await openRepoServer(cli, 'reposerver', connection);
  const { settings } = await openSettings(cli, home);
  controller = cli.use(
    await ApplicationSetController.start(
      { ...controllerOptions(options), kube: home.client, settings, repositories, env, metrics, logger },
      cli.signal,
    ),
  );
  const handler = cli.use(
    new WebhookHandler({
      controller,
      settings,
      parallelism: options['webhook-parallelism-limit'],
      logger,
    }),
  );
  const webhookAddress = listenAddress('webhook-addr', options['webhook-addr']);
  if (webhookAddress) {
    logger.info(`Starting webhook server ${options['webhook-addr']}`);
    cli.use(await WebhookServer.start({ ...webhookAddress, handler, logger }));
  }
  return controller;
}

const controllerOptions = (options: Options) => ({
  namespaces: options['applicationset-namespaces'],
  policy: options.policy,
  allowPolicyOverride: options['enable-policy-override'],
  dryRun: options['dry-run'],
  progressiveSyncs: options['enable-progressive-syncs'],
  refreshGracePeriodSeconds: options['refresh-grace-period-seconds'],
  concurrentReconciliations: options['concurrent-reconciliations'],
  concurrentApplicationUpdates: options['concurrent-application-updates'],
  preservedAnnotations: options['preserved-annotations'],
  preservedLabels: options['preserved-labels'],
  maxResourcesStatusCount: options['max-resources-status-count'],
  metricsLabels: options['metrics-applicationset-labels'],
  leaderElection: options['enable-leader-election'],
  newGitFileGlobbing: options['enable-new-git-file-globbing'],
  queueLimits: {
    bucketSize: Number(options['wq-bucket-size']),
    bucketQps: rateLimit(options['wq-bucket-qps']),
    failureCooldownMs: milliseconds(options['wq-cooldown']),
    baseDelayMs: milliseconds(options['wq-basedelay']),
    maxDelayMs: milliseconds(options['wq-maxdelay']),
    backoffFactor: options['wq-backoff-factor'],
  },
  scm: {
    enabled: options['enable-scm-providers'],
    allowedProviders: options['allowed-scm-providers'],
    rootCaPath: options['scm-root-ca-path'],
    proxyUrl: options['scm-proxy-url'],
    noProxy: options['scm-no-proxy'],
    strictTokenRefs: options['token-ref-strict-mode'],
    gitHubApiMetrics: options['enable-github-api-metrics'],
  },
});

/** Reads an address such as `:8080` or `[::1]:8080`. `0` turns a server off. */
function listenAddress(flag: string, address: string): { host?: string; port: number } | undefined {
  if (address === '' || address === '0') return undefined;
  const [, ipv6, name = '', port = ''] = /^(?:\[([^\]]*)\]|([^:]*)):(\d+)$/.exec(address) ?? [];
  const host = ipv6 ?? name;
  if (port === '' || Number(port) > 65_535)
    throw new ArgoError('CONFIG_INVALID', `--${flag} must have the form "host:port", not "${address}"`);
  return { ...(host !== '' && { host }), port: Number(port) };
}

export const applicationSetControllerProgram = program(
  serviceCommand({ name: NAME, short: 'Starts Argo CD ApplicationSet controller', flags, start }),
);
