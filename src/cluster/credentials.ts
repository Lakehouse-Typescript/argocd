/** Credentials that change over time: token files and the output of exec plugins. */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { normalize } from 'node:path';
import type { ExecProviderConfig } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { getObject, getString, isObject, type JsonObject, parseJson, stringifyJson } from '../json/index.ts';
import type { ClusterConnection } from './config.ts';

/** What identifies the client to the API server. */
export interface Credentials {
  /** Value of the `Authorization` header. */
  authorization?: string;
  /** Client certificate and key in PEM format. */
  certificate?: { cert: string; key: string };
}

/** Hands out the current credentials. */
export interface CredentialSource {
  get(): Promise<Credentials>;
  /** Tells that the server rejected these credentials, so that the next request uses new ones. */
  reject(used: Credentials): void;
}

/** Picks the source for a connection: a fixed token or certificate, a token file, or an exec plugin. */
export function credentialSource(connection: ClusterConnection): CredentialSource {
  const { config, tokenFile = '' } = connection;
  const { username = '', password = '', bearerToken = '', tlsClientConfig } = config;
  const hasBasic = username !== '' || password !== '';
  const hasToken = bearerToken !== '' || tokenFile !== '';
  if (hasBasic && hasToken)
    throw new ArgoError('CONFIG_INVALID', 'username/password or bearer token may be set, but not both');
  const fixed: Credentials = {};
  if (tlsClientConfig.certData && tlsClientConfig.keyData)
    fixed.certificate = { cert: decode(tlsClientConfig.certData), key: decode(tlsClientConfig.keyData) };
  if (hasBasic) fixed.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  if (bearerToken !== '') fixed.authorization = `Bearer ${bearerToken.trim()}`;
  if (tokenFile !== '') return tokenFileSource(tokenFile, fixed);

  const exec = execConfigOf(connection);
  // Like client-go, a plugin only runs when there is no other way to log in.
  if (exec && fixed.authorization === undefined && !fixed.certificate) return execSource(exec, connection);
  return { get: async () => fixed, reject() {} };
}

const decode = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8');

/** Kubelet refreshes a token long before it expires, so reading the file once a minute is often enough. */
const TOKEN_FILE_PERIOD = 50_000;

function tokenFileSource(path: string, fallback: Credentials): CredentialSource {
  let current: { value: Credentials; until: number } | undefined;
  return {
    async get() {
      if (current && current.until > Date.now()) return current.value;
      try {
        const token = (await readFile(path, 'utf8')).trim();
        if (token === '') throw new ArgoError('CONFIG_INVALID', `read empty token from file "${path}"`);
        const value = { ...fallback, authorization: `Bearer ${token}` };
        current = { value, until: Date.now() + TOKEN_FILE_PERIOD };
        return value;
      } catch (error) {
        const last = current?.value ?? fallback;
        if (last.authorization !== undefined) return last;
        throw new ArgoError(
          'UNAUTHENTICATED',
          `failed to read token file "${path}": ${errorMessage(error)}`,
          { cause: error },
        );
      }
    },
    reject(used) {
      if (current?.value === used) current.until = 0;
    },
  };
}

/** The exec plugin of a connection; IAM authentication on AWS is one too. */
function execConfigOf({ config }: ClusterConnection): ExecProviderConfig | undefined {
  const aws = config.awsAuthConfig;
  if (!aws) return config.execProviderConfig;
  const args = ['aws', '--cluster-name', aws.clusterName ?? ''];
  if (aws.roleARN) args.push('--role-arn', aws.roleARN);
  if (aws.profile) args.push('--profile', aws.profile);
  return { apiVersion: 'client.authentication.k8s.io/v1beta1', command: 'argocd-k8s-auth', args };
}

const EXEC_API_VERSIONS = ['client.authentication.k8s.io/v1beta1', 'client.authentication.k8s.io/v1'];
const MAX_PLUGIN_OUTPUT = 10 * 1024 * 1024;
const MAX_CACHED_PLUGINS = 1000;

/** Shared by all clients of the process, because running a plugin is slow and its credentials may be limited. */
const execSources = new Map<string, CredentialSource>();

function execSource(exec: ExecProviderConfig, connection: ClusterConnection): CredentialSource {
  const apiVersion = exec.apiVersion ?? '';
  if (!EXEC_API_VERSIONS.includes(apiVersion))
    throw new ArgoError('CONFIG_INVALID', `exec plugin: invalid apiVersion "${apiVersion}"`);
  const cluster = clusterInfo(exec, connection);
  const mode = connection.interactiveMode ?? 'Never';
  const key = stringifyJson([exec, cluster, mode]);
  const known = execSources.get(key);
  if (known) return known;

  const spec = (): JsonObject => ({
    interactive: isInteractive(mode),
    ...(exec.provideClusterInfo ? { cluster } : {}),
  });
  const source = cachedSource(() => runPlugin(exec, apiVersion, spec()));
  execSources.set(key, source);
  const oldest = execSources.keys().next();
  if (execSources.size > MAX_CACHED_PLUGINS && !oldest.done) execSources.delete(oldest.value);
  return source;
}

/** What a plugin with `provideClusterInfo` learns about the cluster. */
function clusterInfo(exec: ExecProviderConfig, { server, config }: ClusterConnection): JsonObject {
  const { serverName, insecure, caData } = config.tlsClientConfig;
  return {
    server,
    ...(serverName ? { 'tls-server-name': serverName } : {}),
    ...(insecure ? { 'insecure-skip-tls-verify': true } : {}),
    ...(caData ? { 'certificate-authority-data': caData } : {}),
    ...(config.proxyUrl ? { 'proxy-url': config.proxyUrl } : {}),
    ...(config.disableCompression ? { 'disable-compression': true } : {}),
    ...(exec.config ? { config: exec.config } : {}),
  };
}

function isInteractive(mode: string): boolean {
  if (mode === 'Never') return false;
  if (mode === 'Always' && !process.stdin.isTTY)
    throw new ArgoError(
      'CONFIG_INVALID',
      'exec plugin cannot support interactive mode: standard input is not a terminal',
    );
  return process.stdin.isTTY === true;
}

/** Runs the plugin once for all requests that wait for it, and again when the credentials expired. */
function cachedSource(run: () => Promise<{ value: Credentials; expires: number }>): CredentialSource {
  let current: { value: Credentials; expires: number } | undefined;
  let running: Promise<Credentials> | undefined;
  const refresh = async (): Promise<Credentials> => {
    try {
      current = await run();
      return current.value;
    } finally {
      running = undefined;
    }
  };
  return {
    get() {
      if (current && Date.now() <= current.expires) return Promise.resolve(current.value);
      running ??= refresh();
      return running;
    },
    reject(used) {
      if (current?.value === used) current = undefined;
    },
  };
}

async function runPlugin(
  exec: ExecProviderConfig,
  apiVersion: string,
  spec: JsonObject,
): Promise<{ value: Credentials; expires: number }> {
  try {
    const output = await pluginOutput(exec, stringifyJson({ kind: 'ExecCredential', apiVersion, spec }));
    return parsePluginOutput(output, apiVersion);
  } catch (error) {
    throw new ArgoError('UNAUTHENTICATED', `getting credentials: ${errorMessage(error)}`, { cause: error });
  }
}

const INSTALL_HELP = `

It looks like you are trying to use a client-go credential plugin that is not installed.

To learn more about this feature, consult the documentation available at:
      https://kubernetes.io/docs/reference/access-authn-authz/authentication/#client-go-credential-plugins`;

function pluginOutput(exec: ExecProviderConfig, execInfo: string): Promise<string> {
  const command = normalize(exec.command ?? '');
  const failure = (reason: string): ArgoError => new ArgoError('UNAUTHENTICATED', `exec: ${reason}`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, exec.args ?? [], {
      env: { ...process.env, ...exec.env, KUBERNETES_EXEC_INFO: execInfo },
      stdio: [
        getObject(parseJson(execInfo), 'spec')?.interactive === true ? 'inherit' : 'ignore',
        'pipe',
        'inherit',
      ],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_PLUGIN_OUTPUT) child.kill('SIGKILL');
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      const hint = exec.installHint ? `\n\n${exec.installHint}` : '';
      reject(
        error.code === 'ENOENT'
          ? failure(`executable ${command} not found${INSTALL_HELP}${hint}`)
          : failure(error.message),
      );
    });
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(failure(`executable ${command} failed with exit code ${code ?? -1}`));
    });
  });
}

/** Never quotes the output in an error, because it holds the credentials. */
function parsePluginOutput(output: string, apiVersion: string): { value: Credentials; expires: number } {
  const failure = (message: string): ArgoError => new ArgoError('UNAUTHENTICATED', message);
  let answer: unknown;
  try {
    answer = parseJson(output);
  } catch {
    throw failure('decoding stdout: the output is not valid JSON');
  }
  if (!isObject(answer) || getString(answer, 'kind') !== 'ExecCredential')
    throw failure('decoding stdout: the output is not an ExecCredential');
  const version = getString(answer, 'apiVersion');
  if (version !== apiVersion)
    throw failure(
      `exec plugin is configured to use API version ${apiVersion}, plugin returned version ${version}`,
    );
  const status = getObject(answer, 'status');
  if (!status) throw failure("exec plugin didn't return a status field");
  const token = getString(status, 'token');
  const cert = getString(status, 'clientCertificateData');
  const key = getString(status, 'clientKeyData');
  if (token === '' && cert === '' && key === '')
    throw failure("exec plugin didn't return a token or cert/key pair");
  if ((cert === '') !== (key === '')) throw failure('exec plugin returned only certificate or key, not both');
  const expiration = getString(status, 'expirationTimestamp');
  return {
    value: {
      ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
      ...(cert === '' ? {} : { certificate: { cert, key } }),
    },
    expires: expiration === '' ? Number.POSITIVE_INFINITY : Date.parse(expiration),
  };
}
