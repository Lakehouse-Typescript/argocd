/** The program `argocd-server`: the API for the command line client, for scripts and for the web user interface. */
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { DexConnection } from '../auth/index.ts';
import type { Cli } from '../cli/cli.ts';
import { programCompletion } from '../cli/completion/program.ts';
import { helpCommand } from '../cli/help-command.ts';
import { kubeFlags } from '../cli/kube-flags.ts';
import { command } from '../cli/parser/command.ts';
import { bool, type FlagValues, int, text, textList } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { setGlobCacheSize } from '../glob/index.ts';
import { processMetrics } from '../metrics/process.ts';
import { ApiServer } from '../server/api-server.ts';
import { ServerMetrics } from '../server/metrics.ts';
import { applicationParts } from '../server/parts.ts';
import { PLATFORM, SERVER_VERSION } from '../version.ts';
import { uiDirectory } from './assets.ts';
import { openProgramCache, repoServerCacheFlags } from './cache.ts';
import { openHomeCluster, openSettings } from './cluster.ts';
import {
  appStateFlags,
  durationFrom,
  eventFlags,
  logFlags,
  milliseconds,
  redisFlags,
  repoCacheFlags,
  repoServerFlags,
  serverTlsFlags,
  switchFrom,
  tracingFlags,
  withPrefix,
} from './flags.ts';
import { logStart, program, serviceCommand } from './program.ts';
import { openRepoServer } from './repo-connection.ts';
import { configPath, loadAuthorities, tlsVersions } from './tls.ts';
import { warnAboutTracing } from './tracing.ts';

const NAME = 'argocd-server';
const PREFIX = 'ARGOCD_SERVER';
const APP_SET_PREFIX = 'ARGOCD_APPLICATIONSET_CONTROLLER';

const flags = (read: EnvironmentReader) => {
  const variable = (name: string): string => `${PREFIX}_${name}`;
  const textFrom = (name: string, fallback: string, usage: string) =>
    text({ usage, default: read.text(variable(name), fallback) });
  const on = (name: string, usage: string) => switchFrom(read, variable(name), usage);
  const count = (name: string, fallback: number, maximum: number, usage: string) =>
    int({ usage, default: read.integer(variable(name), fallback, 1, maximum) });
  return {
    insecure: on('INSECURE', 'Run server without TLS'),
    staticassets: textFrom(
      'STATIC_ASSETS',
      '/shared/app',
      'Directory path that contains additional static assets',
    ),
    basehref: textFrom(
      'BASEHREF',
      '/',
      'Value for base href in index.html. Used if Argo CD is running behind reverse proxy under subpath different from /',
    ),
    rootpath: textFrom(
      'ROOTPATH',
      '',
      'Used if Argo CD is running behind reverse proxy under subpath different from /',
    ),
    ...logFlags(read, PREFIX, undefined, 'ARGOCD_SERVER_LOG_LEVEL'),
    gloglevel: int({ usage: 'Set the glog logging level' }),
    ...repoServerFlags(read, 'SERVER', {
      address: 'Repo server address',
      plaintext: 'Use a plaintext client (non-TLS) to connect to repository server',
      strictTls: 'Perform strict validation of TLS certificates when connecting to repo server',
    }),
    'dex-server': textFrom('DEX_SERVER', 'argocd-dex-server:5556', 'Dex server address'),
    'dex-server-plaintext': on(
      'DEX_SERVER_PLAINTEXT',
      'Use a plaintext client (non-TLS) to connect to dex server',
    ),
    'dex-server-strict-tls': on(
      'DEX_SERVER_STRICT_TLS',
      'Perform strict validation of TLS certificates when connecting to dex server',
    ),
    'disable-auth': on('DISABLE_AUTH', 'Disable client authentication'),
    'api-content-types': text({
      usage:
        'Semicolon separated list of allowed content types for non GET api requests. Any content type is allowed if empty.',
      default: read.textOrEmpty('ARGOCD_API_CONTENT_TYPES', 'application/json'),
    }),
    'enable-gzip': bool({
      usage: 'Enable GZIP compression',
      default: read.boolean(variable('ENABLE_GZIP'), true),
    }),
    'disable-swagger-ui': on('DISABLE_SWAGGER_UI', 'Disable the Swagger UI (/swagger-ui) endpoint'),
    address: textFrom('LISTEN_ADDRESS', '0.0.0.0', 'Listen on given address'),
    port: int({ usage: 'Listen on given port', default: 8080 }),
    'metrics-address': textFrom('METRICS_LISTEN_ADDRESS', '0.0.0.0', 'Listen for metrics on given address'),
    'metrics-port': int({ usage: 'Start metrics on given port', default: 8083 }),
    ...tracingFlags(read, PREFIX),
    'x-frame-options': textFrom(
      'X_FRAME_OPTIONS',
      'sameorigin',
      'Set X-Frame-Options header in HTTP responses to `value`. To disable, set to "".',
    ),
    'content-security-policy': textFrom(
      'CONTENT_SECURITY_POLICY',
      "frame-ancestors 'self';",
      'Set Content-Security-Policy header in HTTP responses to `value`. To disable, set to "".',
    ),
    'application-namespaces': textList({
      usage: 'List of additional namespaces where application resources can be managed in',
      default: [...read.list('ARGOCD_APPLICATION_NAMESPACES')],
    }),
    'enable-proxy-extension': on('ENABLE_PROXY_EXTENSION', 'Enable Proxy Extension feature'),
    'webhook-parallelism-limit': count(
      'WEBHOOK_PARALLELISM_LIMIT',
      50,
      1000,
      'Number of webhook requests processed concurrently',
    ),
    'glob-cache-size': count(
      'GLOB_CACHE_SIZE',
      10_000,
      2 ** 31 - 1,
      'Maximum number of compiled glob patterns to cache for RBAC evaluation',
    ),
    'webhook-refresh-workers': count(
      'WEBHOOK_REFRESH_WORKERS',
      20,
      1000,
      'Number of webhook refresh requests processed concurrently',
    ),
    ...eventFlags(read),
    'hydrator-enabled': switchFrom(
      read,
      'ARGOCD_HYDRATOR_ENABLED',
      'Feature flag to enable Hydrator. Default ("false")',
    ),
    'sync-with-replace-allowed': bool({
      usage: 'Whether to allow users to select replace for syncs from UI/CLI',
      default: read.boolean('ARGOCD_SYNC_WITH_REPLACE_ALLOWED', true),
    }),
    ...appSetFlags(read),
    ...serverTlsFlags(read),
    'connection-status-cache-expiration': durationFrom(
      read,
      variable('CONNECTION_STATUS_CACHE_EXPIRATION'),
      3_600_000,
      'Cache expiration for cluster/repo connection status',
    ),
    'oidc-cache-expiration': durationFrom(
      read,
      variable('OIDC_CACHE_EXPIRATION'),
      180_000,
      'Cache expiration for OIDC state',
    ),
    'login-attempts-expiration': durationFrom(
      read,
      variable('LOGIN_ATTEMPTS_EXPIRATION'),
      86_400_000,
      'Cache expiration for failed login attempts. DEPRECATED: this flag is unused and will be removed in a future version.',
    ),
    ...appStateFlags(read),
    ...redisFlags(read),
    ...repoCacheFlags(read),
    // Webhooks move manifests in the cache of the repo server.
    ...withPrefix('repo-server-', redisFlags(read, 'REPO_SERVER_')),
  };
};

/** The generators of ApplicationSets run in this program, too, to show what an ApplicationSet would create. */
const appSetFlags = (read: EnvironmentReader) => ({
  'appset-scm-root-ca-path': text({
    usage: 'Provide Root CA Path for self-signed TLS Certificates',
    default: read.text(`${APP_SET_PREFIX}_SCM_ROOT_CA_PATH`),
  }),
  'appset-enable-scm-providers': bool({
    usage:
      'Enable retrieving information from SCM providers, used by the SCM and PR generators (Default: true)',
    default: read.boolean(`${APP_SET_PREFIX}_ENABLE_SCM_PROVIDERS`, true),
  }),
  'appset-allowed-scm-providers': textList({
    usage:
      'The list of allowed custom SCM provider API URLs. This restriction does not apply to SCM or PR generators which do not accept a custom API URL. (Default: Empty = all)',
    default: [...read.list(`${APP_SET_PREFIX}_ALLOWED_SCM_PROVIDERS`)],
  }),
  'appset-enable-new-git-file-globbing': switchFrom(
    read,
    `${APP_SET_PREFIX}_ENABLE_NEW_GIT_FILE_GLOBBING`,
    'Enable new globbing in Git files generator.',
  ),
  'appset-enable-github-api-metrics': switchFrom(
    read,
    `${APP_SET_PREFIX}_ENABLE_GITHUB_API_METRICS`,
    'Enable GitHub API metrics for generators that use the GitHub API',
  ),
});

type Options = FlagValues<ReturnType<typeof flags>>;

async function start(cli: Cli, options: Options): Promise<undefined> {
  const { env, log: logger } = cli;
  const metrics = new ServerMetrics({
    grpcTimeHistogram: env['ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM'] === 'true',
  });
  processMetrics(metrics.registry);
  const home = openHomeCluster(cli, NAME, metrics.clients);
  logStart(cli, 'ArgoCD API Server', { namespace: home.namespace, port: options.port });
  warnAboutTracing(cli, options);
  setGlobCacheSize(options['glob-cache-size']);
  const tls = tlsVersions(cli, options);
  const dex = await dexConnection(cli, options);
  const { basehref: baseHref, rootpath: rootPath } = options;
  if (rootPath !== '' && baseHref !== '' && baseHref !== rootPath)
    logger.warn(`--basehref and --rootpath had conflict: basehref: ${baseHref} rootpath: ${rootPath}`);
  const cache = cli.use(await openProgramCache(cli, options, { metrics: metrics.redis }));
  const repoServerCache = cli.use(
    await openProgramCache(cli, repoServerCacheFlags(cli, options), { prefix: 'REPO_SERVER_' }),
  );
  const repoService = await openRepoServer(cli, 'server', options);
  const { settings, database } = await openSettings(cli, home);
  const contentTypes = options['api-content-types'];
  cli.use(
    await ApiServer.start({
      kube: home.client,
      settings,
      database,
      cache,
      repoService,
      metrics,
      logger,
      env,
      host: options.address,
      port: options.port,
      metricsHost: options['metrics-address'],
      metricsPort: options['metrics-port'],
      insecure: options.insecure,
      tls,
      baseHref,
      rootPath,
      disableAuth: options['disable-auth'],
      contentTypes: contentTypes === '' ? [] : contentTypes.split(';'),
      gzip: options['enable-gzip'],
      frameOptions: options['x-frame-options'],
      contentSecurityPolicy: options['content-security-policy'],
      uiAssets: uiDirectory(),
      staticAssets: options.staticassets,
      swaggerUi: !options['disable-swagger-ui'],
      applicationNamespaces: options['application-namespaces'],
      hydratorEnabled: options['hydrator-enabled'],
      syncWithReplaceAllowed: options['sync-with-replace-allowed'],
      enabledEvents: options['enable-k8s-event'],
      dex,
      parts: applicationParts({
        enableProxyExtension: options['enable-proxy-extension'],
        webhookParallelism: options['webhook-parallelism-limit'],
        webhookRefreshWorkers: options['webhook-refresh-workers'],
        syncWithReplaceAllowed: options['sync-with-replace-allowed'],
        repoServerCache,
        repoCacheExpirationMs: milliseconds(options['repo-cache-expiration']),
        scmRootCaPath: options['appset-scm-root-ca-path'],
        enableScmProviders: options['appset-enable-scm-providers'],
        allowedScmProviders: options['appset-allowed-scm-providers'],
        newGitFileGlobbing: options['appset-enable-new-git-file-globbing'],
        gitHubApiMetrics: options['appset-enable-github-api-metrics'],
        env,
        logger,
      }),
    }),
  );
  return undefined;
}

/** How to reach Dex. With `--dex-server-strict-tls` it must have the certificate that is mounted here. */
async function dexConnection(cli: Cli, options: Options): Promise<DexConnection> {
  const address = options['dex-server'];
  if (options['dex-server-plaintext']) return { address };
  if (!options['dex-server-strict-tls']) return { address, tls: {} };
  const directory = `${configPath(cli)}/dex/tls`;
  const ca = await loadAuthorities([`${directory}/ca.crt`], cli.log);
  const file = `${directory}/tls.crt`;
  try {
    const { raw } = new X509Certificate(await readFile(file));
    return { address, tls: { strict: { ca: ca.join('\n'), certificate: raw } } };
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `failed to load the certificate of Dex from ${file}`, {
      cause: error,
    });
  }
}

const versionCommand = command({
  use: 'version',
  short: 'Print version information',
  flags: { short: bool({ usage: 'print just the version number' }) },
  run(cli, _args, { short }) {
    cli.printLine(`${NAME}: ${SERVER_VERSION}`);
    if (short) return;
    cli.printLine(`  Runtime: Node.js ${process.version}`);
    cli.printLine(`  Platform: ${PLATFORM}`);
  },
});

const EXAMPLES = `  # Start the Argo CD API server with default settings
  $ argocd-server
  
  # Start the Argo CD API server on a custom port and enable tracing
  $ argocd-server --port 8888 --otlp-address localhost:4317`;

export const serverProgram = program(
  serviceCommand({
    name: NAME,
    short: 'Run the ArgoCD API server',
    long: 'The API server is a gRPC/REST server which exposes the API consumed by the Web UI, CLI, and CI/CD systems.  This command runs API server in the foreground.  It can be configured by following options.',
    example: EXAMPLES,
    flags,
    persistentFlags: kubeFlags,
    commands: [helpCommand(NAME), versionCommand, ...programCompletion(NAME)],
    start,
  }),
);
