/** Kubeconfig files: loading, merging and picking a context, with the rules and messages of kubectl. */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ClusterConfig, ExecProviderConfig } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { getArray, getObject, getPath, getString, isObject, type JsonObject, setOwn } from '../json/index.ts';
import { parseYaml } from '../yaml/index.ts';
import type { ClusterConnection, InteractiveMode } from './config.ts';

/** One named entry of a kubeconfig with the directory its relative paths start from. */
export interface KubeconfigEntry {
  value: JsonObject;
  directory: string;
}

/** Kubeconfig files merged into one. */
export interface Kubeconfig {
  currentContext: string;
  contexts: ReadonlyMap<string, KubeconfigEntry>;
  clusters: ReadonlyMap<string, KubeconfigEntry>;
  users: ReadonlyMap<string, KubeconfigEntry>;
}

const SECTIONS = [
  ['contexts', 'context'],
  ['clusters', 'cluster'],
  ['users', 'user'],
] as const;

/** Key of the cluster extension that is handed to exec plugins. */
const EXEC_EXTENSION = 'client.authentication.k8s.io/exec';

/**
 * Loads one explicit file, or else the files of `KUBECONFIG` (which may be missing), or else `~/.kube/config`.
 * For names defined twice the first file wins as a whole.
 */
export function loadKubeconfig(options: { path?: string; env?: NodeJS.ProcessEnv } = {}): Kubeconfig {
  const { path = '', env = process.env } = options;
  if (path !== '' && !existsSync(path))
    throw new ArgoError('CONFIG_INVALID', `stat ${path}: no such file or directory`);
  const list = (env.KUBECONFIG ?? '').split(delimiter);
  const paths = path !== '' ? [path] : env.KUBECONFIG ? list : [join(homedir(), '.kube', 'config')];

  const files: Kubeconfig[] = [];
  const problems: string[] = [];
  for (const file of new Set(paths)) {
    if (file === '' || !existsSync(file)) continue;
    try {
      files.push(parseKubeconfig(readFileSync(file, 'utf8'), dirname(resolve(file))));
    } catch (error) {
      problems.push(`error loading config file "${file}": ${errorMessage(error)}`);
    }
  }
  if (problems.length > 0) throw new ArgoError('CONFIG_INVALID', aggregate(problems));
  return mergeKubeconfigs(files);
}

/** Parses the text of one kubeconfig. Relative paths in it start from `directory`. */
export function parseKubeconfig(text: string, directory = process.cwd()): Kubeconfig {
  const document = parseYaml(text) ?? {};
  if (!isObject(document)) throw new ArgoError('CONFIG_INVALID', 'a kubeconfig must be an object');
  const section = (list: string, field: string): Map<string, KubeconfigEntry> => {
    const entries = new Map<string, KubeconfigEntry>();
    for (const item of getArray(document, list)) {
      const name = getString(item, 'name');
      if (entries.has(name))
        throw new ArgoError('CONFIG_INVALID', `duplicate name "${name}" in list ${list}`);
      entries.set(name, { value: getObject(item, field) ?? {}, directory });
    }
    return entries;
  };
  const [contexts, clusters, users] = SECTIONS.map(([list, field]) => section(list, field));
  return {
    currentContext: getString(document, 'current-context'),
    contexts: contexts ?? new Map(),
    clusters: clusters ?? new Map(),
    users: users ?? new Map(),
  };
}

function mergeKubeconfigs(files: readonly Kubeconfig[]): Kubeconfig {
  const merged = (pick: (file: Kubeconfig) => ReadonlyMap<string, KubeconfigEntry>) =>
    new Map(files.toReversed().flatMap((file) => [...pick(file)]));
  return {
    currentContext: files.find((file) => file.currentContext !== '')?.currentContext ?? '',
    contexts: merged((file) => file.contexts),
    clusters: merged((file) => file.clusters),
    users: merged((file) => file.users),
  };
}

/** Reads a file named by a configuration. The error message is the one of Go. */
export function readConfigFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', fileErrorMessage(path, error), { cause: error });
  }
}

function fileErrorMessage(path: string, error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'ENOENT') return `open ${path}: no such file or directory`;
  if (code === 'EACCES') return `open ${path}: permission denied`;
  if (code === 'EISDIR') return `read ${path}: is a directory`;
  return errorMessage(error);
}

/** What to take from a kubeconfig in place of what its current context says. */
export interface KubeconfigOverrides {
  context?: string;
  cluster?: string;
  user?: string;
}

/** The namespace a context selects, `default` if it names none. */
export function contextNamespace(kubeconfig: Kubeconfig, context = kubeconfig.currentContext): string {
  return getString(kubeconfig.contexts.get(context)?.value, 'namespace') || 'default';
}

/** Builds the connection for a context, the current one by default. */
export function selectConnection(
  kubeconfig: Kubeconfig,
  overrides: KubeconfigOverrides = {},
): ClusterConnection {
  const contextName = overrides.context || kubeconfig.currentContext;
  const context = kubeconfig.contexts.get(contextName);
  if (overrides.context && !context) throw invalid(`context "${contextName}" does not exist`);
  const userName = overrides.user || getString(context?.value, 'user');
  const clusterName = overrides.cluster || getString(context?.value, 'cluster');
  const user = kubeconfig.users.get(userName);
  const cluster = kubeconfig.clusters.get(clusterName);
  if (overrides.user && !user) throw invalid(`auth info "${userName}" does not exist`);
  if (overrides.cluster && !cluster) throw invalid(`cluster "${clusterName}" does not exist`);

  const problems: string[] = [];
  if (contextName !== '' && !context)
    problems.push(`context was not found for specified context: ${contextName}`);
  problems.push(...userProblems(userName, user));
  const found = cluster !== undefined && Object.keys(cluster.value).length > 0;
  if (found) problems.push(...clusterProblems(clusterName, cluster));
  else if (problems.length > 0) problems.push('cluster has no server defined');
  else
    problems.push('no configuration has been provided, try setting KUBERNETES_MASTER environment variable');
  if (!cluster || problems.length > 0) throw invalid(`invalid configuration: ${aggregate(problems)}`);
  return buildConnection(cluster, user);
}

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

/** Joins messages like Go's `utilerrors.Aggregate`. */
function aggregate(messages: readonly string[]): string {
  const unique = [...new Set(messages)];
  return unique.length === 1 ? (unique[0] ?? '') : `[${unique.join(', ')}]`;
}

/** A path in an entry, made absolute. Empty when the field is not set. */
function pathOf(entry: KubeconfigEntry, field: string): string {
  const path = getString(entry.value, field);
  return path === '' || isAbsolute(path) ? path : join(entry.directory, path);
}

function unreadable(label: string, path: string, name: string): string[] {
  if (path === '') return [];
  try {
    readConfigFile(path);
    return [];
  } catch (error) {
    return [`unable to read ${label} ${path} for ${name} due to ${errorMessage(error)}`];
  }
}

function clusterProblems(name: string, entry: KubeconfigEntry): string[] {
  const { value } = entry;
  const problems: string[] = [];
  if (getString(value, 'server') === '')
    problems.push(
      name === '' ? 'default cluster has no server defined' : `no server found for cluster "${name}"`,
    );
  const proxy = getString(value, 'proxy-url');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(proxy)?.[1]?.toLowerCase() ?? '';
  if (proxy !== '' && !['http', 'https', 'socks5'].includes(scheme))
    problems.push(
      `invalid 'proxy-url' "${proxy}" for cluster "${name}": unsupported scheme "${scheme}", must be http, https, or socks5`,
    );
  const caFile = pathOf(entry, 'certificate-authority');
  if (caFile !== '' && getString(value, 'certificate-authority-data') !== '')
    problems.push(
      `certificate-authority-data and certificate-authority are both specified for ${name}. certificate-authority-data will override.`,
    );
  problems.push(...unreadable('certificate-authority', caFile, name));
  return problems;
}

function userProblems(name: string, entry: KubeconfigEntry | undefined): string[] {
  if (!entry) return [];
  const { value } = entry;
  const has = (field: string): boolean => getString(value, field) !== '';
  const problems: string[] = [];
  if (has('client-certificate') || has('client-certificate-data')) {
    if (has('client-certificate') && has('client-certificate-data'))
      problems.push(
        `client-cert-data and client-cert are both specified for ${name}. client-cert-data will override.`,
      );
    if (has('client-key') && has('client-key-data'))
      problems.push(
        `client-key-data and client-key are both specified for ${name}; client-key-data will override`,
      );
    if (!has('client-key') && !has('client-key-data'))
      problems.push(
        `client-key-data or client-key must be specified for ${name} to use the clientCert authentication method.`,
      );
    problems.push(...unreadable('client-cert', pathOf(entry, 'client-certificate'), name));
    problems.push(...unreadable('client-key', pathOf(entry, 'client-key'), name));
  }
  problems.push(...execProblems(name, value));
  if (has('token') && (has('username') || has('password')))
    problems.push(
      `more than one authentication method found for ${name}; found [token basicAuth], only one is allowed`,
    );
  if (
    !has('as') &&
    (has('as-uid') || Object.hasOwn(value, 'as-groups') || Object.hasOwn(value, 'as-user-extra'))
  )
    problems.push(`requesting uid, groups or user-extra for ${name} without impersonating a user`);
  return problems;
}

function execProblems(name: string, user: JsonObject): string[] {
  const exec = getObject(user, 'exec');
  if (!exec) return [];
  const suffix = `for ${name} to use exec authentication plugin`;
  const problems: string[] = [];
  if (getObject(user, 'auth-provider'))
    problems.push(`authProvider cannot be provided in combination with an exec plugin for ${name}`);
  if (getString(exec, 'command') === '') problems.push(`command must be specified ${suffix}`);
  if (getString(exec, 'apiVersion') === '') problems.push(`apiVersion must be specified ${suffix}`);
  if (getArray(exec, 'env').some((item) => getString(item, 'name') === ''))
    problems.push(`env variable name must be specified ${suffix}`);
  const mode = interactiveMode(exec);
  if (mode === '') problems.push(`interactiveMode must be specified ${suffix}`);
  else if (!['Never', 'IfAvailable', 'Always'].includes(mode))
    problems.push(`invalid interactiveMode for ${name}: "${mode}"`);
  return problems;
}

/** The mode has a default only in the older plugin versions. */
function interactiveMode(exec: JsonObject): string {
  const isOld = /^client\.authentication\.k8s\.io\/v1(alpha|beta)1$/.test(getString(exec, 'apiVersion'));
  return getString(exec, 'interactiveMode') || (isOld ? 'IfAvailable' : '');
}

function buildConnection(cluster: KubeconfigEntry, user: KubeconfigEntry | undefined): ClusterConnection {
  const server = getString(cluster.value, 'server');
  const config: ClusterConfig = {
    tlsClientConfig: {
      insecure: getPath(cluster.value, 'insecure-skip-tls-verify') === true,
      ...optional('serverName', getString(cluster.value, 'tls-server-name')),
      ...optional('caData', dataOrFile(cluster, 'certificate-authority')),
    },
    ...optional('proxyUrl', getString(cluster.value, 'proxy-url')),
  };
  if (getPath(cluster.value, 'disable-compression') === true) config.disableCompression = true;
  const connection: ClusterConnection = { server, config };
  // Like kubectl, never send credentials over a connection that is not encrypted.
  if (!user || server.startsWith('http://')) return connection;
  return withUser(connection, cluster, user);
}

const optional = <K extends string>(key: K, value: string): { [P in K]?: string } =>
  value === '' ? {} : ({ [key]: value } as { [P in K]?: string });

function dataOrFile(entry: KubeconfigEntry, field: string): string {
  const data = getString(entry.value, `${field}-data`);
  if (data !== '') return data;
  const path = pathOf(entry, field);
  return path === '' ? '' : readConfigFile(path).toString('base64');
}

function withUser(
  connection: ClusterConnection,
  cluster: KubeconfigEntry,
  user: KubeconfigEntry,
): ClusterConnection {
  const { value } = user;
  const provider = getObject(value, 'auth-provider');
  if (provider)
    throw new ArgoError('UNIMPLEMENTED', `no Auth Provider found for name "${getString(provider, 'name')}"`);
  const exec = getObject(value, 'exec');
  const tokenFile = pathOf(user, 'tokenFile');
  const token = getString(value, 'token') || (tokenFile && readConfigFile(tokenFile).toString('utf8'));
  const userName = getString(value, 'as');
  return {
    server: connection.server,
    config: {
      ...connection.config,
      ...optional('username', getString(value, 'username')),
      ...optional('password', getString(value, 'password')),
      ...optional('bearerToken', token),
      tlsClientConfig: {
        ...connection.config.tlsClientConfig,
        ...optional('certData', dataOrFile(user, 'client-certificate')),
        ...optional('keyData', dataOrFile(user, 'client-key')),
      },
      ...(exec ? { execProviderConfig: execProvider(exec, cluster, user) } : {}),
    },
    ...optional('tokenFile', tokenFile),
    ...(exec ? { interactiveMode: interactiveMode(exec) as InteractiveMode } : {}),
    ...(userName === ''
      ? {}
      : {
          impersonate: {
            userName,
            ...optional('uid', getString(value, 'as-uid')),
            groups: getArray(value, 'as-groups').map(String),
            extra: (getObject(value, 'as-user-extra') ?? {}) as Record<string, string[]>,
          },
        }),
  };
}

function execProvider(exec: JsonObject, cluster: KubeconfigEntry, user: KubeconfigEntry): ExecProviderConfig {
  const command = getString(exec, 'command');
  const env: Record<string, string> = {};
  for (const item of getArray(exec, 'env')) setOwn(env, getString(item, 'name'), getString(item, 'value'));
  const extension = getArray(cluster.value, 'extensions').find(
    (item) => getString(item, 'name') === EXEC_EXTENSION,
  );
  const config = getObject(extension, 'extension');
  return {
    // Only a command with a slash is a path; others are searched in PATH.
    command: command.includes('/') && !isAbsolute(command) ? join(user.directory, command) : command,
    args: getArray(exec, 'args').map(String),
    env,
    apiVersion: getString(exec, 'apiVersion'),
    provideClusterInfo: getPath(exec, 'provideClusterInfo') === true,
    ...optional('installHint', getString(exec, 'installHint')),
    ...(config ? { config } : {}),
  };
}
