/** `argocd admin notifications`: tries triggers and templates before they are in use. */
import { existsSync } from 'node:fs';
import type { AppProject } from '../../../api/types.ts';
import { EnvironmentReader } from '../../../env.ts';
import { errorMessage } from '../../../errors.ts';
import { type ArgocdService, NotificationTools, RepoServerQueries } from '../../../notifications/index.ts';
import { repoServerTls } from '../../../programs/tls.ts';
import { connectRepoServer } from '../../../repo/remote.ts';
import { PROJECTS } from '../../../server/resource-types.ts';
import type { Cli } from '../../cli.ts';
import type { Defaults } from '../../defaults.ts';
import { CommandError } from '../../exit.ts';
import { type KubeAccess, openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { type Command, command } from '../../parser/command.ts';
import { bool, text, texts } from '../../parser/flags.ts';
import { readInput } from '../../remote-file.ts';
import { localTime } from '../../time.ts';
import { helpGroup, openDatabase } from './common.ts';

const toolFlags = {
  ...kubeFlags,
  'argocd-repo-server': text({ usage: 'Argo CD repo server address', default: 'argocd-repo-server:8081' }),
  'argocd-repo-server-plaintext': bool({
    usage: 'Use a plaintext client (non-TLS) to connect to repository server',
  }),
  'argocd-repo-server-strict-tls': bool({
    usage: 'Perform strict validation of TLS certificates when connecting to repo server',
    deprecated: 'use --argocd-repo-server-ca-cert-path instead',
  }),
  'config-map': text({ usage: 'argocd-notifications-cm.yaml file path' }),
  secret: text({
    usage: "argocd-notifications-secret.yaml file path. Use empty secret if provided value is ':empty'",
  }),
};

/** Paths of the certificates. Only `notifications` itself has these flags, so in effect the environment decides. */
function certificateFlags({ env }: Defaults) {
  const read = new EnvironmentReader(env);
  const path = (name: string, fallback = ''): string => read.text(`ARGOCD_REPO_SERVER_${name}`, fallback);
  return {
    'repo-server-ca-cert-path': text({
      usage: 'Path to the repo-server CA certificate file',
      default: path('CA_CERT_PATH'),
    }),
    'repo-server-client-cert-path': text({
      usage:
        'Path to the client certificate file for mTLS. Defaults to the auto-mounted Secret path; mTLS client cert is skipped if the file does not exist.',
      default: path('CLIENT_CERT_PATH', '/app/config/reposerver/mtls/client.crt'),
    }),
    'repo-server-client-cert-key-path': text({
      usage:
        'Path to the client certificate key file for mTLS. Defaults to the auto-mounted Secret path; mTLS client cert is skipped if the file does not exist.',
      default: path('CLIENT_CERT_KEY_PATH', '/app/config/reposerver/mtls/client.key'),
    }),
  };
}

/** The original reports this through another log, with another format and status. */
function openCluster(cli: Cli): KubeAccess {
  try {
    return openKube(cli);
  } catch (error) {
    const now = localTime(new Date(), cli.env).format('2006/01/02 15:04:05');
    cli.printNote(`${now} Failed to parse k8s config: ${errorMessage(error)}`);
    return cli.exit(1);
  }
}

/** Shows a list. The only thing that can go wrong is a format that does not exist. */
async function show(printing: Promise<void>): Promise<void> {
  try {
    await printing;
  } catch (error) {
    throw new CommandError(errorMessage(error), { cause: error });
  }
}

function openTools(cli: Cli): NotificationTools {
  const access = openCluster(cli);
  const { client: kube, namespace } = access;
  const flags = cli.valuesOf(toolFlags);
  const fileOf = (path: string): string => (['', '-', ':empty'].includes(path) ? path : cli.path(path));
  return new NotificationTools({
    kube,
    namespace,
    configMapFile: fileOf(flags['config-map']),
    secretFile: fileOf(flags.secret),
    service: lazyService(cli, access),
    readStdin: () => readInput(cli),
    stdout: (output) => cli.print(output),
    stderr: (output) => cli.io.stderr.write(output),
    logger: cli.log,
  });
}

/** Most templates do not ask the repo server, so it is only connected when one does. */
function lazyService(cli: Cli, access: KubeAccess): ArgocdService {
  let opened: Promise<RepoServerQueries> | undefined;
  const open = (): Promise<RepoServerQueries> => (opened ??= openQueries(cli, access));
  return {
    getCommitMetadata: async (...query) => (await open()).getCommitMetadata(...query),
    getAppDetails: async (...query) => (await open()).getAppDetails(...query),
    getAppProject: async (...query) => (await open()).getAppProject(...query),
  };
}

const REPO_SERVER_TIMEOUT = 5;

async function openQueries(cli: Cli, access: KubeAccess): Promise<RepoServerQueries> {
  const flags = cli.valuesOf(toolFlags);
  const paths = certificateFlags(cli.defaults);
  const address = flags['argocd-repo-server'];
  const tls = await repoServerTls(cli, 'reposerver', {
    'repo-server': address,
    'repo-server-timeout-seconds': REPO_SERVER_TIMEOUT,
    'repo-server-plaintext': flags['argocd-repo-server-plaintext'],
    'repo-server-strict-tls': flags['argocd-repo-server-strict-tls'],
    'repo-server-ca-cert-path': paths['repo-server-ca-cert-path'].default,
    'repo-server-client-cert-path': paths['repo-server-client-cert-path'].default,
    'repo-server-client-cert-key-path': paths['repo-server-client-cert-key-path'].default,
  });
  const repoServer = cli.use(connectRepoServer({ address, tls, timeoutMs: REPO_SERVER_TIMEOUT * 1000 }));
  const { client, namespace } = access;
  return new RepoServerQueries({
    ...(await openDatabase(cli, access)),
    repoServer,
    getProject: async (name, signal) =>
      (await client.get(PROJECTS, name, { namespace, signal })) as Partial<AppProject> as AppProject,
  });
}

/** The two arguments of the commands that try something. */
function takeTwo(args: readonly string[]): [name: string, resource: string] {
  const [name, resource] = args;
  if (name !== undefined && resource !== undefined) return [name, resource];
  throw new CommandError(`expected two arguments, got ${args.length}`);
}

/** The name of an application, or the path of a file with one. */
const resourceOf = (cli: Cli, name: string): string => (existsSync(cli.path(name)) ? cli.path(name) : name);

const getTrigger = command({
  use: 'get',
  short: 'Prints information about configured triggers',
  example: `
# prints all triggers
argocd admin notifications trigger get
# print YAML formatted on-sync-failed trigger definition
argocd admin notifications trigger get on-sync-failed -o=yaml
`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of:json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, args, { output }) =>
    show(openTools(cli).printTriggers(args.length === 1 ? args[0] : undefined, output, cli.signal)),
});

const runTrigger = command({
  use: 'run NAME RESOURCE_NAME',
  short: 'Evaluates specified trigger condition and prints the result',
  example: `
# Execute trigger configured in 'argocd-notification-cm' ConfigMap
argocd admin notifications trigger run on-sync-status-unknown ./sample-app.yaml

# Execute trigger using my-config-map.yaml instead of 'argocd-notifications-cm' ConfigMap
argocd admin notifications trigger run on-sync-status-unknown ./sample-app.yaml \\
    --config-map ./my-config-map.yaml`,
  flags: {},
  run: async (cli, args) => {
    const [name, resource] = takeTwo(args);
    await openTools(cli).runTrigger(name, resourceOf(cli, resource), cli.signal);
  },
});

const getTemplate = command({
  use: 'get',
  short: 'Prints information about configured templates',
  example: `
# prints all templates
argocd admin notifications template get
# print YAML formatted app-sync-succeeded template definition
argocd admin notifications template get app-sync-succeeded -o=yaml
`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of:json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, args, { output }) =>
    show(openTools(cli).printTemplates(args.length === 1 ? args[0] : undefined, output, cli.signal)),
});

const notifyTemplate = command({
  use: 'notify NAME RESOURCE_NAME',
  short: 'Generates notification using the specified template and send it to specified recipients',
  example: `
# Trigger notification using in-cluster config map and secret
argocd admin notifications template notify app-sync-succeeded guestbook --recipient slack:my-slack-channel

# Render notification render generated notification in console
argocd admin notifications template notify app-sync-succeeded guestbook
`,
  flags: {
    recipient: texts({ usage: 'List of recipients', default: ['console:stdout'] }),
  },
  run: async (cli, args, { recipient }) => {
    cli.log.setLevel('debug');
    const [name, resource] = takeTwo(args);
    await openTools(cli).notify(name, resourceOf(cli, resource), recipient, cli.signal);
  },
});

/** Unlike other groups these report an error without a child command. */
const strictGroup = (definition: Omit<Command, 'run'>): Command => ({
  ...definition,
  run: () => {
    throw new CommandError('select child command');
  },
});

/** `argocd admin notifications` */
export const notificationsCommand = helpGroup({
  use: 'notifications',
  short: 'Set of CLI commands that helps manage notifications settings',
  flags: certificateFlags,
  persistentFlags: toolFlags,
  commands: [
    strictGroup({
      use: 'trigger',
      short: 'Notification triggers related commands',
      commands: [runTrigger, getTrigger],
    }),
    strictGroup({
      use: 'template',
      short: 'Notification templates related commands',
      commands: [notifyTemplate, getTemplate],
    }),
  ],
});
