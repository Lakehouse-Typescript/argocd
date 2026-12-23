/** `argocd admin cluster`: clusters as files, and how the controllers share them. */
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Cluster, ClusterConfig, ExecProviderConfig } from '../../../api/types.ts';
import { type ClusterConnection, connectionForCluster, IN_CLUSTER_SERVER } from '../../../cluster/config.ts';
import { ArgoError } from '../../../errors.ts';
import { withoutEmpty } from '../../../json/index.ts';
import { clusterSecretName, clusterToSecret, type Database } from '../../../settings/index.ts';
import { newObject } from '../../../settings/settings-store.ts';
import { stringifyYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import {
  checkEndpoint,
  cloudLogin,
  clusterFlags,
  clusterFrom,
  contextConnection,
  pathFlags,
  printContexts,
} from '../../cluster-options.ts';
import { Exit } from '../../exit.ts';
import { openClient, openKube, readKubeconfig } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { parseLabels } from '../../labels.ts';
import { ManagerAccount } from '../../manager-account.ts';
import { printManifests, readableSecret } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, type FlagValues, text, texts } from '../../parser/flags.ts';
import { namespacesCommand } from './cluster-namespaces.ts';
import { shardsCommand, statsCommand } from './cluster-stats.ts';
import { helpGroup, openDatabase, writeUserFile } from './common.ts';

const kubeconfigCommand = command({
  use: 'kubeconfig CLUSTER_URL OUTPUT_PATH',
  short: 'Generates kubeconfig for the specified cluster',
  example: `
#Generate a kubeconfig for a cluster named "my-cluster" on console
argocd admin cluster kubeconfig my-cluster

#Listing available kubeconfigs for clusters managed by argocd
argocd admin cluster kubeconfig

#Removing a specific kubeconfig file 
argocd admin cluster kubeconfig my-cluster --delete

#Generate a Kubeconfig for a Cluster with TLS Verification Disabled
argocd admin cluster kubeconfig https://cluster-api-url:6443 /path/to/output/kubeconfig.yaml --insecure-skip-tls-verify`,
  flags: {},
  persistentFlags: kubeFlags,
  run: async (cli, args) => {
    const [server, file] = args;
    if (server === undefined || file === undefined || args.length > 2) return cli.exitWithHelp();
    const access = openKube(cli);
    const { database } = await openDatabase(cli, access);
    const connection = connectionForCluster(findCluster(database, server), { env: cli.env });
    await mkdir(dirname(cli.path(file)), { recursive: true });
    await writeUserFile(cli, file, stringifyYaml(kubeconfigFor(connection, access.namespace)), 0o600);
  },
});

function findCluster(database: Database, server: string): Cluster {
  try {
    return database.getCluster(server);
  } catch (error) {
    if (!(error instanceof ArgoError) || error.code !== 'NOT_FOUND') throw error;
    throw new ArgoError(error.code, `rpc error: code = NotFound desc = ${error.message}`, { cause: error });
  }
}

const TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token';

/** A kubeconfig with one context. Everything in it has the address of the cluster as its name. */
function kubeconfigFor({ server, config }: ClusterConnection, namespace: string): object {
  const { tlsClientConfig, username, password, bearerToken, proxyUrl } = config;
  const { insecure, serverName, caData, certData, keyData } = tlsClientConfig;
  const exec = pluginFor(config);
  const login = withoutEmpty<object>({
    'client-certificate-data': certData,
    'client-key-data': keyData,
    username,
    password,
    token: bearerToken,
  });
  const user = {
    ...login,
    ...(exec && {
      exec: {
        ...(exec.apiVersion && { apiVersion: exec.apiVersion }),
        args: exec.args ?? null,
        command: exec.command ?? '',
        env: exec.env ? Object.entries(exec.env).map(([name, value]) => ({ name, value })) : null,
        ...(exec.installHint && { installHint: exec.installHint }),
        interactiveMode: 'Never',
        provideClusterInfo: exec.provideClusterInfo ?? false,
      },
    }),
  };
  const extension = exec?.provideClusterInfo && exec.config;
  const cluster = {
    ...withoutEmpty<object>({
      server,
      'tls-server-name': serverName,
      'insecure-skip-tls-verify': insecure || undefined,
      'certificate-authority-data': caData,
      'proxy-url': proxyUrl,
    }),
    ...(extension && {
      extensions: [{ name: 'client.authentication.k8s.io/exec', extension }],
    }),
  };
  return {
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': server,
    contexts: [{ name: server, context: { cluster: server, namespace, user: server } }],
    clusters: [{ name: server, cluster }],
    users: [{ name: server, user: Object.keys(user).length > 0 ? user : { tokenFile: TOKEN_FILE } }],
  };
}

/** The program that logs in; for AWS it is one that comes with Argo CD. */
function pluginFor({ awsAuthConfig, execProviderConfig }: ClusterConfig): ExecProviderConfig | undefined {
  if (awsAuthConfig === undefined) return execProviderConfig;
  const { clusterName = '', roleARN = '', profile = '' } = awsAuthConfig;
  return {
    apiVersion: 'client.authentication.k8s.io/v1beta1',
    command: 'argocd-k8s-auth',
    args: [
      ...['aws', '--cluster-name', clusterName],
      ...(roleARN === '' ? [] : ['--role-arn', roleARN]),
      ...(profile === '' ? [] : ['--profile', profile]),
    ],
  };
}

const generateFlags = {
  ...clusterFlags,
  annotation: texts({ usage: 'Set metadata annotations (e.g. --annotation key=value)' }),
  'bearer-token': text({ usage: 'Authentication token that should be used to access K8S API server' }),
  'generate-bearer-token': bool({
    usage: 'Generate authentication token that should be used to access K8S API server',
  }),
  label: texts({ usage: 'Set metadata labels (e.g. --label key=value)' }),
  output: text({ short: 'o', usage: 'Output format. One of: json|yaml', default: 'yaml' }),
  'service-account': text({
    usage:
      'System namespace service account to use for kubernetes resource management. If not set then default "argocd-manager" SA will be used',
    default: 'argocd-manager',
  }),
  'system-namespace': text({ usage: 'Use different system namespace', default: 'kube-system' }),
};

const generateCommand = command({
  use: 'generate-spec CONTEXT',
  short: 'Generate declarative config for a cluster',
  persistentFlags: pathFlags,
  flags: generateFlags,
  run: async (cli, args, flags) => {
    cli.log.setLevel('warn');
    const kubeconfig = readKubeconfig(cli, cli.valuesOf(pathFlags).kubeconfig);
    const [context] = args;
    if (context === undefined) {
      cli.log.error('Choose a context name from:');
      printContexts(cli, kubeconfig);
      throw new Exit(1);
    }
    if (!kubeconfig.contexts.has(context)) cli.fatal(`Context ${context} does not exist in kubeconfig`);
    checkEndpoint(cli, flags);
    const connection = contextConnection(cli, context);
    const login = await loginFor(cli, connection, flags);
    const cluster = clusterFrom(
      connection,
      {
        name: flags.name || context,
        namespaces: flags.namespace,
        clusterResources: flags['cluster-resources'],
        labels: parseLabels(flags.label),
        annotations: parseLabels(flags.annotation),
        ...(flags.shard >= 0 && { shard: Number(flags.shard) }),
      },
      login,
    );
    if (flags['in-cluster'] || flags['cluster-endpoint'] === 'internal') cluster.server = IN_CLUSTER_SERVER;
    if (flags['cluster-endpoint'] === 'kube-public')
      cli.log.warn(
        'kube-public cluster endpoints are not supported. Falling back to the endpoint listed in the kubconfig context.',
      );
    printManifests(cli, [readableSecret(secretFor(cluster))], flags.output);
  },
});

const secretFor = (cluster: Cluster) =>
  clusterToSecret(cluster, newObject('Secret', clusterSecretName(cluster.server)));

async function loginFor(
  cli: Cli,
  connection: ClusterConnection,
  flags: FlagValues<typeof generateFlags>,
): Promise<Parameters<typeof clusterFrom>[2]> {
  const login = cloudLogin(flags);
  const bearerToken = flags['bearer-token'];
  if (login.awsAuthConfig || login.execProviderConfig) return { ...login, bearerToken };
  if (!flags['generate-bearer-token']) return { bearerToken: bearerToken || 'bearer-token' };
  const manager = new ManagerAccount(openClient(cli, connection), cli.log, cli.signal);
  return { bearerToken: await manager.token(flags['system-namespace'], flags['service-account']) };
}

/** `argocd admin cluster` */
export const clusterCommand = helpGroup({
  use: 'cluster',
  short: 'Manage clusters configuration',
  example: `
#Generate declarative config for a cluster
argocd admin cluster generate-spec my-cluster -o yaml

#Generate a kubeconfig for a cluster named "my-cluster" and display it in the console
argocd admin cluster kubeconfig my-cluster

#Print information namespaces which Argo CD manages in each cluster
argocd admin cluster namespaces my-cluster `,
  flags: {},
  commands: [kubeconfigCommand, generateCommand, statsCommand, shardsCommand, namespacesCommand],
});
