/** `argocd cluster`: the clusters that Argo CD deploys to. */
import type { Cluster } from '../../api/types.ts';
import type { KubeClient } from '../../cluster/client.ts';
import { IN_CLUSTER_SERVER } from '../../cluster/config.ts';
import { ArgoError, errorMessage, wrapError } from '../../errors.ts';
import { canBackquote, quote } from '../../gotemplate/strconv.ts';
import { getArray, getString } from '../../json/index.ts';
import type { messages } from '../../rpc/index.ts';
import { parseYaml } from '../../yaml/index.ts';
import { onlyArgument } from '../arguments.ts';
import type { Cli } from '../cli.ts';
import type { ApiClient } from '../client.ts';
import {
  checkEndpoint,
  checkProxyUrl,
  cloudLogin,
  clusterFlags,
  clusterFrom,
  contextConnection,
  pathFlags,
  printContexts,
} from '../cluster-options.ts';
import { Exit } from '../exit.ts';
import { openClient, readKubeconfig } from '../kube.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { parseLabels } from '../labels.ts';
import { ManagerAccount } from '../manager-account.ts';
import { printResources, typedJson, unknownFormat } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { bool, type FlagValues, text, texts } from '../parser/flags.ts';

const clusterService = (client: ApiClient) => client.service('cluster.ClusterService');

/** Clusters are named by their address or their name. */
const queryOf = (selector: string): messages.ClusterQuery =>
  /^https?:\/\//.test(selector) ? { server: selector } : { name: selector };

const addFlags = {
  annotation: texts({ usage: 'Set metadata annotations (e.g. --annotation key=value)' }),
  label: texts({ usage: 'Set metadata labels (e.g. --label key=value)' }),
  'proxy-url': text({ usage: 'use proxy to connect cluster' }),
  'server-proxy-url': text({
    usage:
      'use a different proxy URL (or "" for no proxy) for the ArgoCD server to connect to the cluster; if omitted the value from --proxy-url or the kubeconfig is used',
  }),
  'service-account': text({
    usage:
      'System namespace service account to use for kubernetes resource management. If not set then default "argocd-manager" SA will be created',
  }),
  'system-namespace': text({ usage: 'Use different system namespace', default: 'kube-system' }),
  upsert: bool({ usage: 'Override an existing cluster with the same name even if the spec differs' }),
  yes: bool({ short: 'y', usage: 'Skip explicit confirmation' }),
};
type AddValues = FlagValues<typeof addFlags & typeof clusterFlags>;

const addCommand = command({
  use: 'add CONTEXT',
  short: 'argocd cluster add CONTEXT',
  persistentFlags: pathFlags,
  flags: { ...clusterFlags, ...addFlags },
  run: async (cli, args, flags) => {
    const [context] = args;
    if (context === undefined) {
      cli.log.error('Choose a context name from:');
      printContexts(cli, readKubeconfig(cli, cli.valuesOf(pathFlags).kubeconfig));
      throw new Exit(1);
    }
    checkEndpoint(cli, flags);
    const connection = contextConnection(cli, context, flags['proxy-url']);
    const client = openClient(cli, connection);
    const login = await managerLogin(cli, client, context, flags);
    const labels = parseLabels(flags.label);
    const annotations = parseLabels(flags.annotation);
    const service = clusterService(await cli.connect());
    const cluster = clusterFrom(
      connection,
      {
        name: flags.name || context,
        namespaces: flags.namespace,
        clusterResources: flags['cluster-resources'],
        labels,
        annotations,
        ...(flags.shard >= 0 && { shard: Number(flags.shard) }),
        ...(flags.project !== '' && { project: flags.project }),
      },
      login,
    );
    if (cli.isSet('server-proxy-url')) {
      const proxyUrl = flags['server-proxy-url'];
      cluster.config.proxyUrl = proxyUrl === '' ? '' : checkProxyUrl(proxyUrl);
    }
    await applyEndpoint(cli, client, cluster, flags);
    await service.create({ cluster, upsert: flags.upsert }, { signal: cli.signal });
    cli.printLine(`Cluster '${cluster.server}' added`);
  },
});

/** How Argo CD logs in: with a cloud provider, or with a service account that is created if needed. */
async function managerLogin(
  cli: Cli,
  client: KubeClient,
  context: string,
  flags: AddValues,
): Promise<Parameters<typeof clusterFrom>[2]> {
  const login = cloudLogin(flags);
  if (login.awsAuthConfig || login.execProviderConfig) return login;
  const manager = new ManagerAccount(client, cli.log, cli.signal);
  const { 'service-account': account, 'system-namespace': home, namespace: namespaces } = flags;
  if (account !== '') return { bearerToken: await manager.token(home, account) };
  if (cli.io.isOutputTerminal && !flags.yes) {
    const name = canBackquote(context) ? `\`${context}\`` : quote(context);
    const level = namespaces.length > 0 ? 'namespace' : 'cluster';
    const question = `WARNING: This will create a service account \`argocd-manager\` on the cluster referenced by context ${name} with full ${level} level privileges. Do you want to continue [y/N]? `;
    if (!(await cli.prompt.confirm(question))) throw new Exit(1);
  }
  return { bearerToken: await manager.install(home, namespaces) };
}

/** Replaces the address of the kubeconfig if the user wants another one. */
async function applyEndpoint(
  cli: Cli,
  client: KubeClient,
  cluster: Cluster,
  flags: AddValues,
): Promise<void> {
  if (flags['in-cluster'] || flags['cluster-endpoint'] === 'internal') cluster.server = IN_CLUSTER_SERVER;
  if (flags['cluster-endpoint'] !== 'kube-public') return;
  let problem = '<nil>';
  const published = await publicEndpoint(client, cli.signal).catch((error: unknown) => {
    problem = errorMessage(error);
    return { server: '', caData: '' };
  });
  if (published.server === '') {
    cli.log.warn(`Failed to find the cluster endpoint from kube-public data: ${problem}`);
    cli.log.info(`Falling back to the endpoint '${cluster.server}' as listed in the kubeconfig context`);
  } else cluster.server = published.server;
  cluster.config.tlsClientConfig = { ...cluster.config.tlsClientConfig, caData: published.caData };
}

const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps', namespaced: true };

/** What the cluster itself publishes about its address. */
async function publicEndpoint(
  client: KubeClient,
  signal: AbortSignal,
): Promise<{ server: string; caData: string }> {
  const info = await client.get(CONFIG_MAPS, 'cluster-info', { namespace: 'kube-public', signal });
  const text = getString(info, 'data', 'kubeconfig');
  if (text === '') throw new ArgoError('NOT_FOUND', 'cluster-info does not contain a public kubeconfig');
  let clusters: unknown[];
  try {
    clusters = getArray(parseYaml(text), 'clusters');
  } catch (error) {
    throw wrapError('failed to parse cluster-info kubeconfig: error converting YAML to JSON', error);
  }
  if (clusters.length === 0)
    throw new ArgoError('NOT_FOUND', 'cluster-info kubeconfig does not have any clusters');
  return {
    server: getString(clusters[0], 'cluster', 'server'),
    caData: getString(clusters[0], 'cluster', 'certificate-authority-data'),
  };
}

const setCommand = command({
  use: 'set NAME',
  short: 'Set cluster information',
  example: `  # Set cluster information
  argocd cluster set CLUSTER_NAME --name new-cluster-name --namespace '*'
  argocd cluster set CLUSTER_NAME --name new-cluster-name --namespace namespace-one --namespace namespace-two`,
  flags: {
    annotation: texts({ usage: 'Set metadata annotations (e.g. --annotation key=value)' }),
    label: texts({ usage: 'Set metadata labels (e.g. --label key=value)' }),
    name: text({ usage: 'Overwrite the cluster name' }),
    namespace: texts({
      usage: "List of namespaces which are allowed to manage. Specify '*' to manage all namespaces",
    }),
  },
  run: async (cli, args, flags) => {
    const name = onlyArgument(cli, args);
    const service = clusterService(await cli.connect());
    const [first = ''] = flags.namespace;
    const isAll = flags.namespace.length === 1 && first === '*';
    const updatedFields = [
      ...(flags.name === '' ? [] : ['name']),
      ...(cli.isSet('namespace') ? ['namespaces'] : []),
      ...(cli.isSet('label') ? ['labels'] : []),
      ...(cli.isSet('annotation') ? ['annotations'] : []),
    ];
    const cluster: Cluster = {
      server: '',
      name: flags.name,
      config: { tlsClientConfig: { insecure: false } },
      namespaces: isAll ? [''] : flags.namespace,
      labels: parseLabels(flags.label),
      annotations: parseLabels(flags.annotation),
    };
    if (updatedFields.length === 0) {
      cli.printLine('Specify the cluster field to be updated.');
      return;
    }
    const request = { cluster, updatedFields, id: { type: 'name', value: name } };
    try {
      await service.update(request, { signal: cli.signal });
    } catch (error) {
      if (error instanceof ArgoError && error.code === 'PERMISSION_DENIED')
        cli.log.error(
          'Ensure that the cluster is present and you have the necessary permissions to update the cluster',
        );
      throw error;
    }
    cli.printLine(`Cluster '${name}' updated.`);
  },
});

const getCommand = command({
  use: 'get SERVER/NAME',
  short: 'Get cluster information',
  example: `argocd cluster get https://12.34.567.89
argocd cluster get in-cluster`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|server', default: 'yaml' }),
  },
  run: async (cli, args, { output }) => {
    if (args.length === 0) cli.exitWithHelp();
    const service = clusterService(await cli.connect());
    const clusters: Cluster[] = [];
    for (const selector of args) clusters.push(await service.get(queryOf(selector), { signal: cli.signal }));
    if (output === 'wide' || output === '') for (const cluster of clusters) printDetails(cli, cluster);
    else printClusters(cli, clusters, output, true);
  },
});

function printDetails(cli: Cli, cluster: Cluster): void {
  const { config, namespaces } = cluster;
  cli.print(`Cluster information

  Server URL:            ${cluster.server}
  Server Name:           ${cluster.name || '-'}
  Server Version:        ${cluster.info?.serverVersion ?? ''}
  Namespaces:        \t ${namespaces?.join(', ') || 'all namespaces'}

TLS configuration

  Client cert:           ${Boolean(config.tlsClientConfig.certData)}
  Cert validation:       ${!config.tlsClientConfig.insecure}

Authentication

  Basic authentication:  ${Boolean(config.username)}
  oAuth authentication:  ${Boolean(config.bearerToken)}
  AWS authentication:    ${Boolean(config.awsAuthConfig)}

Disable compression: ${config.disableCompression ?? false}

Use proxy: ${Boolean(config.proxyUrl)}

`);
}

const listCommand = command({
  use: 'list',
  short: 'List configured clusters',
  example: `
# List Clusters in Default "Wide" Format
argocd cluster list

# List Cluster via specifying the server
argocd cluster list --server <ARGOCD_SERVER_ADDRESS>

# List Clusters in JSON Format
argocd cluster list -o json --server <ARGOCD_SERVER_ADDRESS>

# List Clusters in YAML Format
argocd cluster list -o yaml --server <ARGOCD_SERVER_ADDRESS>

# List Clusters that have been added to your Argo CD 
argocd cluster list -o server <ARGOCD_SERVER_ADDRESS>

`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|server', default: 'wide' }),
  },
  run: async (cli, _args, { output }) => {
    const service = clusterService(await cli.connect());
    const { items } = await service.list({}, { signal: cli.signal });
    const clusters = items ?? [];
    if (output === 'wide' || output === '')
      cli.printTable(['SERVER\tNAME\tVERSION\tSTATUS\tMESSAGE\tPROJECT', ...clusters.map(clusterRow)]);
    else printClusters(cli, clusters, output, false);
  },
});

function clusterRow({ server, name, namespaces, info, project = '' }: Cluster): string {
  const count = namespaces?.length ?? 0;
  const { status = '', message = '' } = info?.connectionState ?? {};
  const address = count > 0 ? `${server} (${count} namespaces)` : server;
  return [address, name, info?.serverVersion ?? '', status, message, project].join('\t');
}

function printClusters(cli: Cli, clusters: readonly Cluster[], output: string, isSingle: boolean): void {
  if (output === 'json' || output === 'yaml')
    printResources(
      cli,
      clusters.map((cluster) => typedJson('v1alpha1.Cluster', cluster)),
      output,
      isSingle,
    );
  else if (output === 'server') for (const { server } of clusters) cli.printLine(server);
  else throw unknownFormat(output);
}

const WARNING = 'Any Apps deploying to this cluster will go to health status Unknown.';

const removeCommand = command({
  use: 'rm SERVER/NAME',
  short: 'Remove cluster credentials',
  example: `argocd cluster rm https://12.34.567.89
argocd cluster rm cluster-name`,
  flags: {
    yes: bool({ short: 'y', usage: 'Turn off prompting to confirm remove of cluster resources' }),
  },
  run: async (cli, args, { yes }) => {
    if (args.length === 0) cli.exitWithHelp();
    const service = clusterService(await cli.connect());
    let isConfirmed = yes;
    /** Asks once per cluster until the user agrees to all. */
    const confirm = async (selector: string): Promise<boolean> => {
      if (isConfirmed) return true;
      const question = `Are you sure you want to remove '${selector}'? ${WARNING}`;
      const answer =
        args.length === 1
          ? await cli.prompt.choice(`${question}[y/n] `, 'yes', 'no', 'all')
          : await cli.prompt.choice(
              `${question}[y/n/A] where 'A' is to remove all specified clusters without prompting. Any Apps deploying to these clusters will go to health status Unknown. `,
              'yes',
              'no',
              'all',
            );
      isConfirmed = args.length > 1 && answer === 'a';
      return isConfirmed || answer === 'y';
    };
    for (const selector of args) {
      if (!(await confirm(selector))) {
        cli.printLine(`The command to remove '${selector}' was cancelled.`);
        continue;
      }
      const { name } = await service.get(queryOf(selector), { signal: cli.signal });
      await service.delete(queryOf(selector), { signal: cli.signal });
      cli.printLine(`Cluster '${selector}' removed`);
      const client = openClient(cli, contextConnection(cli, name));
      await new ManagerAccount(client, cli.log, cli.signal).uninstall();
    }
  },
});

const rotateCommand = command({
  use: 'rotate-auth SERVER/NAME',
  short: 'argocd cluster rotate-auth SERVER/NAME',
  example: `argocd cluster rotate-auth https://12.34.567.89
argocd cluster rotate-auth cluster-name`,
  flags: {},
  run: async (cli, args) => {
    const selector = onlyArgument(cli, args);
    const service = clusterService(await cli.connect());
    await service.rotateAuth(queryOf(selector), { signal: cli.signal });
    cli.printLine(`Cluster '${selector}' rotated auth`);
  },
});

/** `argocd cluster` */
export const clusterCommand = group({
  use: 'cluster',
  short: 'Manage cluster credentials',
  example: `  # List all known clusters in JSON format:
  argocd cluster list -o json

  # Add a target cluster configuration to ArgoCD. The context must exist in your kubectl config:
  argocd cluster add example-cluster

  # Get specific details about a cluster in plain text (wide) format:
  argocd cluster get example-cluster -o wide

  # Remove a target cluster context from ArgoCD
  argocd cluster rm example-cluster

  # Set a target cluster context from ArgoCD
  argocd cluster set CLUSTER_NAME --name new-cluster-name --namespace '*'
  argocd cluster set CLUSTER_NAME --name new-cluster-name --namespace namespace-one --namespace namespace-two`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [addCommand, getCommand, listCommand, removeCommand, rotateCommand, setCommand],
});
