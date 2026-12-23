/** Access to a Kubernetes cluster with the flags of `kubectl`. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KubeClient } from '../cluster/client.ts';
import type { Impersonation } from '../cluster/config.ts';
import { type ClusterConnection, inClusterConnection } from '../cluster/config.ts';
import {
  contextNamespace,
  type Kubeconfig,
  loadKubeconfig,
  selectConnection,
} from '../cluster/kubeconfig.ts';
import { ArgoError } from '../errors.ts';
import { pathError } from '../files.ts';
import type { Cli } from './cli.ts';
import { kubeFlags } from './kube-flags.ts';
import type { FlagValues } from './parser/flags.ts';

type KubeOptions = FlagValues<typeof kubeFlags>;

/** A cluster and the namespace to work in. */
export interface KubeAccess {
  readonly connection: ClusterConnection;
  readonly client: KubeClient;
  readonly namespace: string;
}

/** Opens the cluster that the flags of `kubectl` choose. It is closed at the end of the command. */
export function openKube(cli: Cli): KubeAccess {
  const { connection, namespace } = kubeConnection(cli);
  return { connection, namespace, client: openClient(cli, connection) };
}

/** A client that is closed at the end of the command. */
export function openClient(cli: Cli, connection: ClusterConnection): KubeClient {
  const client = new KubeClient(connection, { userAgent: 'argocd', logger: cli.log });
  cli.use({ [Symbol.dispose]: () => client.close() });
  return client;
}

/** The connection that the flags and the kubeconfig describe, or that of the pod in which the program runs. */
export function kubeConnection(cli: Cli): Omit<KubeAccess, 'client'> {
  const { options, kubeconfig, context } = kubeChoice(cli);
  const namespace = kubeNamespace(cli);
  const isEmpty = kubeconfig.clusters.size === 0 && options.server === '';
  if (isEmpty && cli.env['KUBERNETES_SERVICE_HOST'])
    return { connection: inClusterConnection({ env: { ...cli.env } }), namespace: podNamespace(options) };
  return { connection: withOverrides(cli, connectionOf(kubeconfig, context, options), options), namespace };
}

/** The namespace that the flags or the kubeconfig choose. */
export function kubeNamespace(cli: Cli): string {
  const { options, kubeconfig, context } = kubeChoice(cli);
  return options.namespace || contextNamespace(kubeconfig, context || kubeconfig.currentContext);
}

function kubeChoice(cli: Cli): { options: KubeOptions; kubeconfig: Kubeconfig; context: string } {
  const options = cli.valuesOf(kubeFlags);
  // The server programs do not have the flags of the client, which need a home directory.
  const context = options.context || (cli.flags.get('kube-context') ? cli.options['kube-context'] : '');
  return { options, kubeconfig: readKubeconfig(cli, options.kubeconfig), context };
}

/** Loads one file, or else those of `KUBECONFIG`, or else the one in the home directory. */
export function readKubeconfig(cli: Cli, path = ''): Kubeconfig {
  const { HOME = '', KUBECONFIG = join(HOME, '.kube', 'config') } = cli.env;
  return loadKubeconfig({ path: path === '' ? '' : cli.path(path), env: { KUBECONFIG } });
}

function podNamespace({ namespace }: KubeOptions): string {
  if (namespace !== '') return namespace;
  try {
    return readFileSync('/var/run/secrets/kubernetes.io/serviceaccount/namespace', 'utf8').trim();
  } catch {
    return 'default';
  }
}

function connectionOf(kubeconfig: Kubeconfig, context: string, options: KubeOptions): ClusterConnection {
  if (options.server !== '' && kubeconfig.clusters.size === 0)
    return { server: options.server, config: { tlsClientConfig: { insecure: false } } };
  const { cluster, user } = options;
  return selectConnection(kubeconfig, { context, cluster, user });
}

/** Flags for single settings win over the kubeconfig. */
function withOverrides(cli: Cli, connection: ClusterConnection, options: KubeOptions): ClusterConnection {
  const { config } = connection;
  const file = (name: 'certificate-authority' | 'client-certificate' | 'client-key'): string =>
    options[name] === '' ? '' : readBase64(cli.path(options[name]));
  const caData = file('certificate-authority');
  const isInsecure = options['insecure-skip-tls-verify'];
  const { caData: oldCaData, ...tls } = config.tlsClientConfig;
  const hasLogin = options.token !== '' || options.username !== '';
  const { bearerToken, username, password, execProviderConfig, ...rest } = config;
  const login = {
    ...(options.token !== '' && { bearerToken: options.token }),
    ...(options.username !== '' && { username: options.username, password: options.password }),
  };
  const impersonate = impersonation(options) ?? connection.impersonate;
  const { tokenFile, ...others } = connection;
  return {
    ...others,
    ...(tokenFile !== undefined && !hasLogin && { tokenFile }),
    ...(options.server !== '' && { server: options.server }),
    config: {
      ...rest,
      ...(hasLogin ? login : withoutUndefined({ bearerToken, username, password, execProviderConfig })),
      ...(options['proxy-url'] !== '' && { proxyUrl: options['proxy-url'] }),
      ...(options['disable-compression'] && { disableCompression: true }),
      tlsClientConfig: {
        ...tls,
        ...withoutUndefined({ caData: isInsecure ? undefined : caData || oldCaData }),
        ...withoutEmptyTexts({
          certData: file('client-certificate'),
          keyData: file('client-key'),
          serverName: options['tls-server-name'],
        }),
        insecure: isInsecure || (tls.insecure && caData === ''),
      },
    },
    ...(impersonate !== undefined && { impersonate }),
  };
}

function impersonation({ as: userName, 'as-uid': uid, 'as-group': groups }: KubeOptions) {
  if (userName !== '') return { userName, uid, groups } satisfies Impersonation;
  if (uid !== '' || groups.length > 0)
    throw new ArgoError(
      'CONFIG_INVALID',
      'requesting uid, groups or user-extra without impersonating a user',
    );
  return undefined;
}

function readBase64(path: string): string {
  try {
    return readFileSync(path).toString('base64');
  } catch (error) {
    throw pathError('open', path, error);
  }
}

type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

const withoutUndefined = <T extends object>(value: T): Defined<T> =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Defined<T>;

const withoutEmptyTexts = <T extends Record<string, string>>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== '')) as Partial<T>;
