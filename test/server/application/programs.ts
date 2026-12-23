/** Starts the original API server and ours for a cluster in memory, and sends them requests. */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, request as sendRequest } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { sleep } from '../../../src/async.ts';
import { signToken } from '../../../src/auth/jwt.ts';
import {
  type CacheOptions,
  cacheOptionsFromEnv,
  type OpenCache,
  openCache,
  type StoredAppState,
} from '../../../src/cache/index.ts';
import { KubeClient } from '../../../src/cluster/client.ts';
import type { ClusterConnection } from '../../../src/cluster/config.ts';
import { stringifyJson } from '../../../src/json/index.ts';
import type { Logger } from '../../../src/log.ts';
import { RepoServer } from '../../../src/repo/index.ts';
import { ApiServer, type ApiServerOptions } from '../../../src/server/api-server.ts';
import { Database, kubeObjectSource, SettingsManager } from '../../../src/settings/index.ts';
import { temporaryDirectory } from '../../git/support.ts';

// Our repo server needs the same Helm as the original.
process.env['PATH'] = `/opt/oracle/bin:${process.env['PATH']}`;

const ORIGINAL = '/opt/oracle/bin/argocd';
const ORIGINAL_NAME = 'ARGOCD_BINARY_NAME';
/** Namespace of Argo CD in the scenes. */
export const NAMESPACE = 'argocd';
/** The key of all tokens. */
export const SIGNATURE = 'test-signature';

/** One request. */
export interface Step {
  /** The subject of a token, such as `admin:login`; nobody by default. */
  readonly as?: string | undefined;
  /** The subject of a token that is sent as the cookie of the user interface. */
  readonly cookie?: string;
  readonly method?: string;
  /** Path with query. */
  readonly path: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string | string[]>>;
}

/** The same requests from different users; `undefined` is nobody. */
export const asEverybody = (users: readonly (string | undefined)[], ...steps: Step[]): Step[] =>
  steps.flatMap((step) => users.map((as) => (as === undefined ? step : { ...step, as })));

/** A token of a user that never ends. */
export const tokenOf = (subject: string, id = `id-of-${subject}`): string =>
  signToken({ subject, issuedAt: 1_700_000_000, id }, Buffer.from(SIGNATURE));

/** The cookie of somebody who has logged in to the user interface. */
export const cookieOf = (subject: string): string => `argocd.token=${tokenOf(subject)}`;

/** Sends a request exactly as given, which `fetch` would not do. */
export function send(
  url: string,
  step: Step,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const { as, cookie, method = 'GET', path, body, headers = {} } = step;
  const { hostname, port } = new URL(url);
  const payload = typeof body === 'string' ? body : body === undefined ? undefined : stringifyJson(body);
  return new Promise((resolve, reject) => {
    const allHeaders = {
      ...(as !== undefined && { authorization: `Bearer ${tokenOf(as)}` }),
      ...(cookie !== undefined && { cookie: cookieOf(cookie) }),
      ...(method !== 'GET' && { 'content-type': 'application/json' }),
      ...(payload !== undefined && { 'content-length': Buffer.byteLength(payload) }),
      ...headers,
    };
    const request = sendRequest({ hostname, port, method, path, agent: false, headers: allHeaders });
    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    request.on('error', reject);
    request.setTimeout(20_000, () => request.destroy(new Error(`no answer to ${method} ${path}`)));
    request.end(payload);
  });
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const cacheOptions = (redis: string | undefined): CacheOptions => {
  const options = cacheOptionsFromEnv(redis === undefined ? {} : { REDIS_SERVER: redis });
  return redis === undefined ? { ...options, redis: undefined } : options;
};

/** Starts a program and resolves when its port answers. */
async function startProgram(
  t: TestContext,
  file: string,
  args: readonly string[],
  port: number,
  env: Record<string, string> = {},
): Promise<ChildProcess> {
  const child = spawn(file, args, {
    env: { PATH: process.env['PATH'] ?? '', HOME: temporaryDirectory(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-20_000);
      if (process.env['SHOW_LOG']) process.stderr.write(chunk);
    });
  t.after(() => void child.kill('SIGKILL'));
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 300)
      throw new Error(`${file} ${args.join(' ')} failed:\n${log}`);
    if (await canConnect(port)) return child;
    await sleep(100);
  }
}

async function canConnect(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch (error) {
    // Redis and gRPC answer with something else than HTTP/1.
    const { cause, name } = error as Error;
    return !String(cause).includes('ECONNREFUSED') && name !== 'TimeoutError';
  }
}

/** What to start a server with. */
export interface Installation {
  /** Flags of the original, and the options that stand for them. */
  readonly flags?: readonly string[];
  readonly options?: Partial<ApiServerOptions>;
  /** Environment variables of the original. */
  readonly env?: Readonly<Record<string, string>>;
  /** Fills the cache with what the controller would write. */
  readonly prepare?: ((state: StoredAppState) => Promise<void>) | undefined;
  /** Does that again and again, as if the applications changed all the time. */
  readonly isBusy?: boolean | undefined;
}

/** Fills the cache. */
async function fill(
  t: TestContext,
  { prepare, isBusy = false }: Pick<Installation, 'prepare' | 'isBusy'>,
  { appState }: OpenCache,
): Promise<void> {
  await prepare?.(appState);
  if (!isBusy) return;
  const timer = setInterval(() => void prepare?.(appState), 100);
  t.after(() => clearInterval(timer));
}

/** Where Argo CD runs. */
export interface Home {
  readonly connection: ClusterConnection;
  /** `argocd` by default. */
  readonly namespace?: string;
  /** The file with the same connection for the original; it is written when there is none. */
  readonly kubeconfig?: string;
}

/** Starts the original with everything that it needs. Returns its URL. */
export async function startOriginal(
  t: TestContext,
  installation: Installation,
  { connection: { server }, namespace = NAMESPACE, ...home }: Home,
): Promise<string> {
  const { flags = [], env = {} } = installation;
  const [redis = 0, repo = 0, repoMetrics = 0, port = 0, metrics = 0] = await Promise.all(
    Array.from({ length: 5 }, freePort),
  );
  const directory = temporaryDirectory();
  const { kubeconfig = join(directory, 'kubeconfig') } = home;
  const context = { cluster: 'fake', user: 'fake', namespace };
  if (home.kubeconfig === undefined)
    writeFileSync(
      kubeconfig,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        clusters: [{ name: 'fake', cluster: { server } }],
        contexts: [{ name: 'fake', context }],
        users: [{ name: 'fake', user: {} }],
        'current-context': 'fake',
      }),
    );
  const variables: Record<string, string> = { ARGOCD_GPG_ENABLED: 'false', TMPDIR: directory, ...env };
  for (const name of ['TLS', 'SSH', 'GPG']) {
    variables[`ARGOCD_${name}_DATA_PATH`] = join(directory, name);
    mkdirSync(join(directory, name));
  }
  const redisArgs = ['--port', `${redis}`, '--save', '', '--dir', directory];
  await startProgram(t, '/usr/bin/redis-server', redisArgs, redis);
  const cache = await openCache(cacheOptions(`127.0.0.1:${redis}`));
  await fill(t, installation, cache);
  t.after(() => cache.close());
  const local = ['--redis', `127.0.0.1:${redis}`];
  await startProgram(
    t,
    ORIGINAL,
    [
      ...local,
      '--port',
      `${repo}`,
      '--metrics-port',
      `${repoMetrics}`,
      '--disable-tls',
      '--client-ca-path',
      '',
    ],
    repo,
    { ...variables, [ORIGINAL_NAME]: 'argocd-repo-server' },
  );
  await startProgram(
    t,
    ORIGINAL,
    [
      ...[...local, '--repo-server', `127.0.0.1:${repo}`, '--repo-server-plaintext'],
      ...['--kubeconfig', kubeconfig, '--namespace', namespace, '--insecure', '--address', '127.0.0.1'],
      ...['--port', `${port}`, '--metrics-port', `${metrics}`, '--staticassets', join(directory, 'none')],
      ...flags,
    ],
    port,
    { ...variables, [ORIGINAL_NAME]: 'argocd-server' },
  );
  return `http://127.0.0.1:${port}`;
}

/** Logs to standard error when `SHOW_LOG` is set. */
function showLogger(): Logger {
  const write =
    (level: string) =>
    (message: string, fields: object = {}): void => {
      if (process.env['SHOW_LOG']) process.stderr.write(`${level} ${message} ${JSON.stringify(fields)}\n`);
    };
  const logger: Logger = {
    error: write('error'),
    warn: write('warn'),
    info: write('info'),
    debug: () => undefined,
    with: () => logger,
  };
  return logger;
}

/** Starts our server. */
export async function startOurs(
  t: TestContext,
  installation: Installation,
  { connection, namespace = NAMESPACE }: Home,
): Promise<{ url: string; server: ApiServer }> {
  const logger = showLogger();
  const kube = new KubeClient(connection);
  const cache = await openCache(cacheOptions(undefined));
  await fill(t, installation, cache);
  const settings = await SettingsManager.open(kubeObjectSource(kube, namespace), { logger });
  const database = await Database.open(settings, { getServerVersion: async () => 'v1.37.4' });
  const repoService = await RepoServer.start({ pluginSocketDirectory: '/nonexistent' });
  const server = await ApiServer.start({
    kube,
    settings,
    database,
    cache,
    repoService,
    logger,
    insecure: true,
    host: '127.0.0.1',
    port: 0,
    metricsPort: 0,
    ...installation.options,
  });
  t.after(async () => {
    await server.close();
    await repoService.close();
    await settings.close();
    await cache.close();
    await kube.close();
  });
  return { url: `http://127.0.0.1:${server.port}`, server };
}
