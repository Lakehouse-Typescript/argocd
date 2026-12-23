/** How to reach an API server: what a cluster secret, a kubeconfig or the pod's service account say about it. */
import { existsSync, readFileSync } from 'node:fs';
import type { ClusterConfig } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { loadKubeconfig, readConfigFile, selectConnection } from './kubeconfig.ts';

/** Who a request is made as, when that is not the authenticated user. */
export interface Impersonation {
  userName: string;
  uid?: string;
  groups?: readonly string[];
  extra?: Readonly<Record<string, readonly string[]>>;
}

/** Whether an exec plugin may read from the terminal, as `interactiveMode` in a kubeconfig. */
export type InteractiveMode = 'Never' | 'IfAvailable' | 'Always';

/** Everything needed to talk to one API server. */
export interface ClusterConnection {
  /** URL of the API server; may have a path. */
  server: string;
  /** Credentials and TLS settings, with the JSON shape of `config` in an Argo CD cluster secret. */
  config: ClusterConfig;
  /** File with the bearer token. It is read again regularly, because service account tokens rotate. */
  tokenFile?: string;
  impersonate?: Impersonation;
  /** `Never` by default. */
  interactiveMode?: InteractiveMode;
}

/** Address that stands for the cluster Argo CD itself runs in. */
export const IN_CLUSTER_SERVER = 'https://kubernetes.default.svc';

const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/** Options of {@link inClusterConnection}. */
export interface InClusterOptions {
  env?: NodeJS.ProcessEnv;
  /** Directory with `token`, `ca.crt` and `namespace`. */
  directory?: string;
}

/** The connection a pod has through its service account. Throws `CONFIG_INVALID` outside of a cluster. */
export function inClusterConnection(options: InClusterOptions = {}): ClusterConnection {
  const { env = process.env, directory = SERVICE_ACCOUNT_DIR } = options;
  const host = env.KUBERNETES_SERVICE_HOST ?? '';
  const port = env.KUBERNETES_SERVICE_PORT ?? '';
  if (host === '' || port === '') {
    throw new ArgoError(
      'CONFIG_INVALID',
      'unable to load in-cluster configuration, KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be defined',
    );
  }
  const tokenFile = `${directory}/token`;
  return {
    server: `https://${host.includes(':') ? `[${host}]` : host}:${port}`,
    config: {
      bearerToken: readConfigFile(tokenFile).toString('utf8'),
      tlsClientConfig: { insecure: false, ...serviceAccountCa(directory) },
    },
    tokenFile,
  };
}

/** The namespace of the pod in which this process runs, or `undefined` outside of a cluster. */
export function inClusterNamespace(options: InClusterOptions = {}): string | undefined {
  const { env = process.env, directory = SERVICE_ACCOUNT_DIR } = options;
  const isInCluster = Boolean(env.KUBERNETES_SERVICE_HOST && env.KUBERNETES_SERVICE_PORT);
  if (!isInCluster || !existsSync(`${directory}/token`)) return undefined;
  const { POD_NAMESPACE: name = '' } = env;
  if (name !== '') return name;
  try {
    return readFileSync(`${directory}/namespace`, 'utf8').trim() || 'default';
  } catch {
    return 'default';
  }
}

/** Without a readable CA file the system's certificates count, like in the original. */
function serviceAccountCa(directory: string): { caData?: string } {
  try {
    return { caData: readFileSync(`${directory}/ca.crt`).toString('base64') };
  } catch {
    return {};
  }
}

/**
 * The connection for a cluster registered in Argo CD. The in-cluster address uses the service account of the pod; with
 * `ARGOCD_FAKE_IN_CLUSTER=true` it uses the kubeconfig instead, for development outside of a cluster.
 */
export function connectionForCluster(
  cluster: { server: string; config: ClusterConfig },
  options: InClusterOptions = {},
): ClusterConnection {
  const { config } = cluster;
  const connection = baseConnection(cluster, options);
  const proxyUrl = config.proxyUrl ?? '';
  if (proxyUrl !== '') checkProxyUrl(proxyUrl);
  return {
    ...connection,
    config: {
      ...connection.config,
      ...(proxyUrl === '' ? {} : { proxyUrl }),
      disableCompression: config.disableCompression ?? false,
    },
  };
}

/** Finds out how to reach a cluster that is registered in Argo CD. */
export type ConnectCluster = (cluster: { server: string; config: ClusterConfig }) => ClusterConnection;

/** For a program that runs outside of the cluster of Argo CD: reaches that cluster in the given way. */
export const connectFromOutside =
  (home: ClusterConnection): ConnectCluster =>
  (cluster) =>
    cluster.server === IN_CLUSTER_SERVER ? home : connectionForCluster(cluster);

function baseConnection(
  { server, config }: { server: string; config: ClusterConfig },
  options: InClusterOptions,
): ClusterConnection {
  if (server !== IN_CLUSTER_SERVER) return { server, config: withoutUnusedCredentials(config) };
  try {
    if (isTrue((options.env ?? process.env).ARGOCD_FAKE_IN_CLUSTER))
      return selectConnection(loadKubeconfig(options.env === undefined ? {} : { env: options.env }));
    const connection = inClusterConnection(options);
    const { username = '', password = '', bearerToken = '' } = config;
    if (username === '' && password === '' && bearerToken === '') return connection;
    return {
      server: connection.server,
      config: { tlsClientConfig: connection.config.tlsClientConfig, username, password, bearerToken },
    };
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `unable to create K8s REST config: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** With an AWS or exec provider the original ignores a user name, password and token next to it. */
function withoutUnusedCredentials(config: ClusterConfig): ClusterConfig {
  if (config.awsAuthConfig === undefined && config.execProviderConfig === undefined) return config;
  const { username: _username, password: _password, bearerToken: _bearerToken, ...rest } = config;
  return rest;
}

/** Go's `strconv.ParseBool` for the values that mean true. */
const isTrue = (text: string | undefined): boolean => /^(1|t|T|TRUE|true|True)$/.test(text ?? '');

function checkProxyUrl(text: string): void {
  const scheme = URL.canParse(text) ? new URL(text).protocol.slice(0, -1) : '';
  if (['http', 'https', 'socks5'].includes(scheme)) return;
  throw new ArgoError(
    'CONFIG_INVALID',
    `unable to create K8s REST config, can\`t parse proxy url: failed to parse proxy url, unsupported scheme "${scheme}", must be http, https, or socks5`,
  );
}
