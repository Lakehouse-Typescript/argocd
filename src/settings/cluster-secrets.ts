/** Clusters as Argo CD stores them: one secret for each. */
import type { AWSAuthConfig, Cluster, ClusterConfig, ExecProviderConfig } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { sortedKeys, withoutEmpty } from '../json/index.ts';
import { annotationsOf, type KubernetesObject, labelsOf, nameOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { trimSlashes } from '../project/destinations.ts';
import {
  anything,
  base64,
  decodeJson,
  flag,
  list,
  mapOf,
  parseInteger,
  type Read,
  struct,
  text,
} from './go-decode.ts';
import { secretData, withSecretData } from './objects.ts';
import { MANAGED_BY, withSecretType } from './secret-names.ts';
import { SECRET_TYPE_LABEL } from './settings-store.ts';
import { StatusError } from './status-error.ts';
import { formatTimestamp, parseTimestamp } from './time.ts';
import { splitList } from './tools.ts';
import { xxhash64 } from './xxhash.ts';

const REFRESH = 'argocd.argoproj.io/refresh';
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

const CONFIG = struct('v1alpha1.ClusterConfig', {
  username: text,
  password: text,
  bearerToken: text,
  tlsClientConfig: struct('v1alpha1.TLSClientConfig', {
    insecure: flag,
    serverName: text,
    certData: base64,
    keyData: base64,
    caData: base64,
  }),
  awsAuthConfig: struct('v1alpha1.AWSAuthConfig', { clusterName: text, roleARN: text, profile: text }),
  execProviderConfig: struct('v1alpha1.ExecProviderConfig', {
    command: text,
    args: list(text),
    env: mapOf(text),
    apiVersion: text,
    installHint: text,
    provideClusterInfo: flag,
    config: anything,
  }),
  disableCompression: flag,
  proxyUrl: text,
});

/** Reads the `config` of a cluster secret. Throws CONFIG_INVALID, without showing any of it. */
function parseConfig(secret: KubernetesObject): ClusterConfig {
  const json = secretData(secret).get('config') ?? '';
  let config: Read<typeof CONFIG> = {};
  try {
    if (json !== '') config = decodeJson(json, CONFIG) ?? {};
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `failed to unmarshal cluster config: ${errorMessage(error)}`);
  }
  const { tlsClientConfig, awsAuthConfig, execProviderConfig: exec, ...simple } = config;
  return orderedConfig({
    ...simple,
    tlsClientConfig: { insecure: false, ...tlsClientConfig },
    ...(awsAuthConfig && { awsAuthConfig }),
    ...(exec && {
      execProviderConfig: {
        ...exec,
        ...(exec.env && { env: Object.fromEntries(exec.env) }),
      } as ExecProviderConfig,
    }),
  });
}

/**
 * The configuration with its fields in the order of the original, and without empty ones. Clients of the API may leave
 * out everything.
 */
function orderedConfig(config: Partial<ClusterConfig> = {}): ClusterConfig {
  const { tlsClientConfig, awsAuthConfig: aws, execProviderConfig: exec } = config;
  const tls: Partial<ClusterConfig['tlsClientConfig']> = tlsClientConfig ?? {};
  return {
    ...withoutEmpty({
      username: config.username,
      password: config.password,
      bearerToken: config.bearerToken,
    }),
    tlsClientConfig: {
      insecure: tls.insecure ?? false,
      ...withoutEmpty({
        serverName: tls.serverName,
        certData: tls.certData,
        keyData: tls.keyData,
        caData: tls.caData,
      }),
    },
    ...(aws && {
      awsAuthConfig: withoutEmpty<AWSAuthConfig>({
        clusterName: aws.clusterName,
        roleARN: aws.roleARN,
        profile: aws.profile,
      }),
    }),
    ...(exec && { execProviderConfig: orderedExecConfig(exec) }),
    ...withoutEmpty({ disableCompression: config.disableCompression, proxyUrl: config.proxyUrl }),
  };
}

function orderedExecConfig(exec: ExecProviderConfig): ExecProviderConfig {
  const { env = {}, config } = exec;
  const names = sortedKeys(env);
  return {
    ...withoutEmpty({ command: exec.command, args: exec.args }),
    ...(names.length > 0 && { env: Object.fromEntries(names.map((name) => [name, env[name] ?? ''])) }),
    ...withoutEmpty({
      apiVersion: exec.apiVersion,
      installHint: exec.installHint,
      provideClusterInfo: exec.provideClusterInfo,
    }),
    ...(config !== undefined && { config }),
  };
}

const ESCAPED = /[<>&\u2028\u2029]/g;

/** JSON as Go writes it for structs: the fields keep their order. */
const structJson = (value: object): string =>
  JSON.stringify(value).replace(ESCAPED, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Changes when the name, the URL or the credentials of a cluster change. The same number as in the original.
 */
export function clusterIdentityHash({ server, name, config }: Cluster): bigint {
  const connectionState = { status: '', message: '', attemptedAt: null };
  const identity = {
    server,
    name,
    config: orderedConfig(config),
    connectionState,
    info: { connectionState, cacheInfo: {}, applicationsCount: 0 },
  };
  return xxhash64(Buffer.from(structJson(identity)));
}

/** A cluster with the hash of its configuration. */
export const withConfigHash = (cluster: Cluster): Cluster => ({
  ...cluster,
  // JavaScript rounds it, which does no harm: the number only shows that something has changed.
  configHash: Number(clusterIdentityHash(cluster)),
});

/** Reads the secret of a cluster. Throws CONFIG_INVALID when its credentials cannot be read. */
export function clusterFromSecret(secret: KubernetesObject, logger: Logger): Cluster {
  const data = secretData(secret);
  const warn = (what: string, error: unknown): undefined =>
    void logger.warn(
      `Error while parsing ${what} in cluster secret '${nameOf(secret)}': ${errorMessage(error)}`,
    );
  const parsed = <T>(what: string, value: string | undefined, parse: (value: string) => T): T | undefined => {
    if (value === undefined) return undefined;
    try {
      return parse(value);
    } catch (error) {
      return warn(what, error);
    }
  };
  const refreshRequestedAt = parsed('date', annotationsOf(secret)[REFRESH], (value) =>
    formatTimestamp(parseTimestamp(value)),
  );
  const shard = parsed('shard', data.get('shard'), (value) => parseInteger(value, 'Atoi'));
  const { [SECRET_TYPE_LABEL]: _type, ...labels } = labelsOf(secret);
  const { [LAST_APPLIED]: _applied, [MANAGED_BY]: _managed, ...annotations } = annotationsOf(secret);
  return withConfigHash({
    server: trimSlashes(data.get('server') ?? ''),
    name: data.get('name') ?? '',
    config: parseConfig(secret),
    ...withoutEmpty({
      namespaces: splitList(data.get('namespaces') ?? ''),
      project: data.get('project'),
      clusterResources: data.get('clusterResources') === 'true',
    }),
    ...(Object.keys(labels).length > 0 && { labels }),
    ...(Object.keys(annotations).length > 0 && { annotations }),
    ...(refreshRequestedAt !== undefined && { refreshRequestedAt }),
    ...(shard !== undefined && { shard }),
  });
}

/** Writes a cluster into its secret. Everything that was in the secret before is replaced. */
export function clusterToSecret(cluster: Cluster, secret: KubernetesObject): KubernetesObject {
  const { labels, annotations = {}, refreshRequestedAt } = cluster;
  if (annotations[LAST_APPLIED])
    throw new StatusError('InvalidArgument', `annotation ${LAST_APPLIED} cannot be set`);
  const data = new Map(
    Object.entries(
      withoutEmpty<Record<string, string>>({
        server: trimSlashes(cluster.server),
        name: cluster.name || cluster.server,
        namespaces: cluster.namespaces?.join(','),
        config: structJson(orderedConfig(cluster.config)),
        shard: cluster.shard?.toString(),
        clusterResources: cluster.clusterResources ? 'true' : undefined,
        project: cluster.project,
      }),
    ),
  );
  const { [REFRESH]: _refresh, ...otherAnnotations } = annotations;
  const requested = refreshRequestedAt && {
    [REFRESH]: formatTimestamp(new Date(refreshRequestedAt)),
  };
  const metadata = {
    ...secret.metadata,
    labels: { ...labels },
    annotations: { ...otherAnnotations, ...requested },
  };
  return withSecretType(withSecretData({ ...secret, metadata, data: {} }, data), 'cluster');
}
