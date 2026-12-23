/** The command `argocd-typescript serve`: all of Argo CD in one process. The original has nothing like it. */
import { ArgoCd } from '../argo-cd.ts';
import type { Cli } from '../cli/cli.ts';
import { bool, type FlagValues, int, text, textList } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ARGO_CD_VERSION } from '../version.ts';
import { program, serviceCommand } from './program.ts';

const flags = (read: EnvironmentReader) => ({
  kubeconfig: text({ usage: 'Path to the kubeconfig of the cluster with the settings and applications' }),
  context: text({ usage: 'Name of the context in the kubeconfig' }),
  namespace: text({ short: 'n', usage: 'Namespace of Argo CD', default: 'argocd' }),
  install: bool({
    usage: 'Create the kinds, the namespace and the default settings of Argo CD if they are missing',
  }),
  address: text({ usage: 'Address to listen on', default: '127.0.0.1' }),
  port: int({ short: 'p', usage: 'Port to listen on, 0 for any free one', default: 8080 }),
  tls: bool({
    usage: 'Encrypt connections. Always done unless --address is an address of this machine only',
  }),
  'disable-auth': bool({ usage: 'Let everybody do everything without a login' }),
  'application-namespaces': textList({
    usage: 'Other namespaces that may have applications and ApplicationSets',
    default: [...read.list('ARGOCD_APPLICATION_NAMESPACES')],
  }),
  'hydrator-enabled': bool({
    usage: 'Render applications that have a source hydrator into branches',
    default: read.boolean('ARGOCD_HYDRATOR_ENABLED', false),
  }),
  'metrics-port': int({ usage: 'Port for the metrics of the controller, -1 for none', default: -1 }),
  logformat: text({ usage: 'Set the logging format. One of: json|text', default: 'text' }),
  loglevel: text({ usage: 'Set the logging level. One of: debug|info|warn|error', default: 'warn' }),
});

async function start(cli: Cli, options: FlagValues<ReturnType<typeof flags>>): Promise<undefined> {
  const { namespace, kubeconfig, context, address: host, 'metrics-port': metricsPort } = options;
  const argocd = cli.use(
    await ArgoCd.start({
      kubeconfig: kubeconfig === '' ? '' : cli.path(kubeconfig),
      context,
      namespace,
      install: options.install,
      host,
      port: options.port,
      ...(options.tls && { tls: true }),
      disableAuth: options['disable-auth'],
      applicationNamespaces: options['application-namespaces'],
      hydrator: options['hydrator-enabled'],
      ...(metricsPort >= 0 && { metricsPort }),
      env: cli.env,
      logger: cli.log,
      signal: cli.signal,
    }),
  );
  cli.printLine(`Argo CD ${ARGO_CD_VERSION} runs at ${argocd.url}`);
  if (!options['disable-auth'])
    cli.printLine(
      `Log in as admin. This shows the first password: argocd-typescript admin initial-password -n ${namespace}`,
    );
}

export const serveProgram = program(
  serviceCommand({
    name: 'serve',
    short: 'Runs all of Argo CD in one process',
    long: 'Runs the user interface, the API, the repo server and all controllers of Argo CD in this process. It works with the cluster of a kubeconfig and starts nothing there. Settings and applications are the same objects as those of an installation in the cluster.',
    example: `  # Try Argo CD with the current cluster
  argocd-typescript serve --install`,
    flags,
    start,
  }),
);
