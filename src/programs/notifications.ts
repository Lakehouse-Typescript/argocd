/** The program `argocd-notifications`: tells users what happens to their applications. */
import type { Cli } from '../cli/cli.ts';
import { kubeFlags } from '../cli/kube-flags.ts';
import { bool, type FlagValues, int, text, textList } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { processMetrics } from '../metrics/process.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { MetricsServer } from '../metrics/server.ts';
import {
  DEFAULT_CONFIG_MAP_NAME,
  DEFAULT_SECRET_NAME,
  NotificationsController,
  notificationsOptionsFromEnv,
} from '../notifications/index.ts';
import { openHomeCluster, openSettings } from './cluster.ts';
import { logFlags, repoServerTlsFlags, switchFrom } from './flags.ts';
import { logStart, program, serviceCommand } from './program.ts';
import { openRepoServer } from './repo-connection.ts';

const COMPONENT = 'NOTIFICATION_CONTROLLER';

/** Limit of the original for each request to the repo server. */
const REPO_SERVER_TIMEOUT_SECONDS = 5;

const flags = (read: EnvironmentReader) => {
  const variable = (name: string): string => `ARGOCD_${COMPONENT}_${name}`;
  return {
    ...kubeFlags,
    'processors-count': int({
      usage: 'Processors count.',
      default: read.integer(variable('PROCESSORS_COUNT'), 1, 1),
    }),
    'app-label-selector': text({ usage: 'App label selector.' }),
    ...logFlags(read, 'ARGOCD_NOTIFICATIONS_CONTROLLER'),
    'metrics-port': int({ usage: 'Metrics port', default: 9001 }),
    'argocd-repo-server': text({
      usage: 'Argo CD repo server address',
      default: 'argocd-repo-server:8081',
    }),
    'argocd-repo-server-plaintext': switchFrom(
      read,
      variable('REPO_SERVER_PLAINTEXT'),
      'Use a plaintext client (non-TLS) to connect to repository server',
    ),
    'argocd-repo-server-strict-tls': bool({
      usage: 'Perform strict validation of TLS certificates when connecting to repo server',
      deprecated: 'use --argocd-repo-server-ca-cert-path instead',
    }),
    'config-map-name': text({
      usage: 'Set notifications ConfigMap name',
      default: DEFAULT_CONFIG_MAP_NAME,
    }),
    'secret-name': text({ usage: 'Set notifications Secret name', default: DEFAULT_SECRET_NAME }),
    'application-namespaces': textList({
      usage: 'List of additional namespaces that this controller should send notifications for',
      default: [...read.list('ARGOCD_APPLICATION_NAMESPACES')],
    }),
    'self-service-notification-enabled': switchFrom(
      read,
      variable('SELF_SERVICE_NOTIFICATION_ENABLED'),
      'Allows the Argo CD notification controller to pull notification config from the namespace that the resource is in. This is useful for self-service notification.',
    ),
    ...repoServerTlsFlags(read, COMPONENT),
  };
};

async function start(cli: Cli, options: FlagValues<ReturnType<typeof flags>>): Promise<undefined> {
  const { env, log: logger } = cli;
  const home = openHomeCluster(cli, 'argocd-notifications-controller');
  logStart(cli, 'ArgoCD Notifications Controller', { namespace: home.namespace });
  const repoServer = await openRepoServer(cli, 'reposerver', {
    ...options,
    'repo-server': options['argocd-repo-server'],
    'repo-server-plaintext': options['argocd-repo-server-plaintext'],
    'repo-server-strict-tls': options['argocd-repo-server-strict-tls'],
    'repo-server-timeout-seconds': REPO_SERVER_TIMEOUT_SECONDS,
  });
  const port = options['metrics-port'];
  const metrics = new MetricsRegistry();
  processMetrics(metrics);
  cli.use(await MetricsServer.start({ registry: metrics, port, host: '0.0.0.0', logger }));
  logger.info(`serving metrics on port ${port}`);
  const { settings, database } = await openSettings(cli, home);
  cli.use(
    await NotificationsController.start(
      {
        ...notificationsOptionsFromEnv(env),
        kube: home.client,
        namespace: home.namespace,
        repoServer,
        settings,
        database,
        applicationNamespaces: options['application-namespaces'],
        appLabelSelector: options['app-label-selector'],
        processors: options['processors-count'],
        configMapName: options['config-map-name'],
        secretName: options['secret-name'],
        selfService: options['self-service-notification-enabled'],
        metrics,
        logger,
      },
      cli.signal,
    ),
  );
}

export const notificationsProgram = program(
  serviceCommand({
    name: 'argocd-notifications',
    short: 'Starts Argo CD Notifications controller',
    flags,
    start,
  }),
);
