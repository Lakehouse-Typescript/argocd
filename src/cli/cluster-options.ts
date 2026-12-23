/** The flags that describe a cluster to manage. */
import type { AWSAuthConfig, Cluster, ExecProviderConfig } from '../api/types.ts';
import type { ClusterConnection } from '../cluster/config.ts';
import { type Kubeconfig, selectConnection } from '../cluster/kubeconfig.ts';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { parseUrl } from '../gotemplate/url.ts';
import { compareStrings, getString } from '../json/index.ts';
import type { Cli } from './cli.ts';
import { readKubeconfig } from './kube.ts';
import { bool, type FlagValues, int64, text, textMap, texts } from './parser/flags.ts';

/** The flags that describe a cluster. */
export const clusterFlags = {
  'aws-cluster-name': text({
    usage: 'AWS Cluster name if set then aws cli eks token command will be used to access cluster',
  }),
  'aws-profile': text({
    usage:
      'Optional AWS profile. If set then AWS IAM Authenticator uses this profile to perform cluster operations instead of the default AWS credential provider chain.',
  }),
  'aws-role-arn': text({
    usage:
      'Optional AWS role arn. If set then AWS IAM Authenticator assumes a role to perform cluster operations instead of the default AWS credential provider chain.',
  }),
  'cluster-endpoint': text({
    usage:
      "Cluster endpoint to use. Can be one of the following: 'kubeconfig', 'kube-public', or 'internal'.",
  }),
  'cluster-resources': bool({
    usage:
      'Indicates if cluster level resources should be managed. The setting is used only if list of managed namespaces is not empty.',
  }),
  'disable-compression': bool({ usage: 'Bypasses automatic GZip compression requests to the server' }),
  'exec-command': text({
    usage:
      'Command to run to provide client credentials to the cluster. You may need to build a custom ArgoCD image to ensure the command is available at runtime.',
  }),
  'exec-command-api-version': text({
    usage: 'Preferred input version of the ExecInfo for the --exec-command executable',
  }),
  'exec-command-args': texts({ usage: 'Arguments to supply to the --exec-command executable' }),
  'exec-command-env': textMap({
    usage: 'Environment vars to set when running the --exec-command executable',
  }),
  'exec-command-install-hint': text({
    usage: "Text shown to the user when the --exec-command executable doesn't seem to be present",
  }),
  'in-cluster': bool({
    usage:
      'Indicates Argo CD resides inside this cluster and should connect using the internal k8s hostname (kubernetes.default.svc)',
  }),
  name: text({ usage: 'Overwrite the cluster name' }),
  namespace: texts({ usage: 'List of namespaces which are allowed to manage' }),
  project: text({ usage: 'project of the cluster' }),
  shard: int64({ usage: 'Cluster shard number; inferred from hostname if not set', default: -1 }),
};

type ClusterValues = FlagValues<typeof clusterFlags>;

/** Ends the command when two flags choose the address of the cluster. */
export function checkEndpoint(cli: Cli, flags: ClusterValues): void {
  if (flags['in-cluster'] && flags['cluster-endpoint'] !== '')
    cli.fatal('Can only use one of --in-cluster or --cluster-endpoint');
}

/** Credentials that the user gives in place of a token. */
export function cloudLogin(flags: ClusterValues): {
  awsAuthConfig?: AWSAuthConfig;
  execProviderConfig?: ExecProviderConfig;
} {
  if (flags['aws-cluster-name'] !== '')
    return {
      awsAuthConfig: {
        clusterName: flags['aws-cluster-name'],
        roleARN: flags['aws-role-arn'],
        profile: flags['aws-profile'],
      },
    };
  if (flags['exec-command'] === '') return {};
  return {
    execProviderConfig: {
      command: flags['exec-command'],
      args: flags['exec-command-args'],
      env: Object.fromEntries(flags['exec-command-env']),
      apiVersion: flags['exec-command-api-version'],
      installHint: flags['exec-command-install-hint'],
    },
  };
}

/** The flag that chooses a kubeconfig. */
export const pathFlags = { kubeconfig: text({ usage: 'use a particular kubeconfig file' }) };

/** The connection that a context of the kubeconfig describes. */
export function contextConnection(cli: Cli, context: string, proxy = ''): ClusterConnection {
  const kubeconfig = readKubeconfig(cli, cli.valuesOf(pathFlags).kubeconfig);
  const entry = kubeconfig.contexts.get(context);
  if (entry === undefined)
    throw new ArgoError('CONFIG_INVALID', `context ${context} does not exist in kubeconfig`);
  const cluster = getString(entry.value, 'cluster');
  const user = getString(entry.value, 'user');
  const connection = selectConnection(kubeconfig, { context, cluster, user });
  const { config } = connection;
  return {
    ...connection,
    config: {
      ...config,
      ...(proxy !== '' && { proxyUrl: checkProxyUrl(proxy) }),
      // Kubernetes ignores the settings for TLS when there is none.
      ...(connection.server.startsWith('http://') && { tlsClientConfig: { insecure: false } }),
    },
  };
}

/** What the API server gets to know about a cluster. The login of the kubeconfig counts only for certificates. */
export function clusterFrom(
  connection: ClusterConnection,
  details: Omit<Cluster, 'server' | 'config'>,
  login: ReturnType<typeof cloudLogin> & { readonly bearerToken?: string },
): Cluster {
  const { tlsClientConfig, disableCompression = false, proxyUrl = '' } = connection.config;
  const { bearerToken = '', ...cloud } = login;
  const hasCertificate = Boolean(tlsClientConfig.certData && tlsClientConfig.keyData);
  return {
    ...details,
    server: connection.server,
    config: {
      tlsClientConfig,
      ...cloud,
      disableCompression,
      proxyUrl,
      ...(!hasCertificate && { bearerToken }),
    },
  };
}

/** Checks the address of a proxy for a cluster. */
export function checkProxyUrl(text: string): string {
  const { scheme } = parseUrl(text);
  if (!['http', 'https', 'socks5'].includes(scheme))
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `failed to parse proxy url, unsupported scheme ${quote(scheme)}, must be http, https, or socks5`,
    );
  return text;
}

/** Prints the contexts of a kubeconfig. */
export function printContexts(cli: Cli, { contexts, clusters, currentContext }: Kubeconfig): void {
  const rows = [...contexts].sort(([a], [b]) => compareStrings(a, b));
  cli.printTable([
    'CURRENT\tNAME\tCLUSTER\tSERVER',
    ...rows.flatMap(([name, { value }]) => {
      const cluster = getString(value, 'cluster');
      const entry = clusters.get(cluster);
      const mark = name === currentContext ? '*' : ' ';
      return entry ? [[mark, name, cluster, getString(entry.value, 'server')].join('\t')] : [];
    }),
  ]);
}
