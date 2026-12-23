/**
 * Plays a list of requests against the original API server and ours, and compares every answer and what is left in the
 * cluster afterwards.
 *
 * Ours has a cluster in memory (`FakeApiServer`). `RECORD=1` starts the original (`/opt/oracle/bin/argocd`, with its repo
 * server and Redis) for a namespace of the cluster of `KUBECONFIG_TEST` with the same objects, and stores what it does
 * in `test/fixtures/server`. `LIVE=1` lets ours use that cluster too.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, request as sendRequest } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { signToken } from '../../src/auth/jwt.ts';
import {
  type CacheOptions,
  cacheOptionsFromEnv,
  openCache,
  type StoredAppState,
} from '../../src/cache/index.ts';
import { KubeClient, type ResourceType } from '../../src/cluster/client.ts';
import type { ClusterConnection } from '../../src/cluster/config.ts';
import { cloneJson, isObject, type JsonObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { type KubernetesObject, parseApiVersion } from '../../src/kube/types.ts';
import type { Logger } from '../../src/log.ts';
import { RepoServer } from '../../src/repo/index.ts';
import { ApiServer, type ApiServerOptions } from '../../src/server/api-server.ts';
import { Database, kubeObjectSource, SettingsManager } from '../../src/settings/index.ts';
import { BUILT_IN_RESOURCES } from '../cluster/support/built-in-resources.ts';
import { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import {
  clusterClient,
  clusterConnection,
  createNamespace,
  deleteNamespace,
} from '../cluster/support/k3s.ts';
import { temporaryDirectory } from '../git/support.ts';
import { configMapOf, secretOf } from '../settings/fake-source.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'server');
const ORIGINAL = '/opt/oracle/bin/argocd';
const SIGNATURE = 'test-signature';
/** `password` */
const PASSWORD_HASH = '$2b$04$vlalcoPC4EoWBmE.9y/SZ.3Wi9AMWVWGC2K87OKtiEORN76GZHVXy';

const argoResource = (name: string, kind: string) => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  kind,
  namespaced: true,
});
const RESOURCES = [
  ...BUILT_IN_RESOURCES,
  argoResource('applications', 'Application'),
  argoResource('applicationsets', 'ApplicationSet'),
  argoResource('appprojects', 'AppProject'),
];

/** Who sends a request: a subject of tokens such as `admin:login`, or nobody. */
export type User = string | undefined;

/** One request. */
export interface Step {
  readonly as?: User;
  readonly method?: string;
  /** Path with query. */
  readonly path?: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Asks the port for metrics. */
  readonly isForMetrics?: boolean;
  /** Runs the original's command line client with these arguments instead of sending a request. */
  readonly command?: readonly string[];
  /** What the command reads from its input. */
  readonly input?: string;
}

/** An installation and what happens to it. */
export interface Scene {
  /** Data of `argocd-cm`. */
  readonly config?: Record<string, string>;
  /** More data of `argocd-secret`. */
  readonly secret?: Record<string, string>;
  /** Data of `argocd-rbac-cm`. */
  readonly rbac?: Record<string, string>;
  readonly objects?: readonly KubernetesObject[];
  /** The program with a small user interface, see `test/fixtures/server/ui`. */
  readonly hasUi?: boolean;
  /** Flags of the original and the options that stand for them. */
  readonly flags?: readonly string[];
  readonly options?: Partial<ApiServerOptions>;
  /** Fills the cache with what the controller would write. */
  readonly prepare?: (state: StoredAppState) => Promise<void>;
  readonly steps: readonly Step[];
  /** Texts that differ in every run, such as addresses of servers, with their placeholders. */
  readonly places?: Readonly<Record<string, string>>;
}

/** An answer in a form that can be compared. */
export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[]>;
  readonly body: unknown;
}

/** The same request from different users; `undefined` is nobody. */
export const asEverybody = (users: readonly User[], ...steps: Step[]): Step[] =>
  steps.flatMap((step) => users.map((as) => (as === undefined ? step : { ...step, as })));

/** Where a server listens. */
interface Addresses {
  readonly url: string;
  readonly metricsUrl: string;
}

/** What a server did. */
interface Outcome {
  readonly answers: Answer[];
  /** The objects that Argo CD may change, by kind. */
  readonly objects: Record<string, KubernetesObject[]>;
}

/** A token of a user that never ends. Both servers have the same key. */
export const tokenOf = (subject: string, id = `id-of-${subject}`): string =>
  signToken({ subject, issuedAt: 1_700_000_000, id }, Buffer.from(SIGNATURE));

/** A cluster with the objects of a scene. */
interface TestCluster {
  readonly namespace: string;
  readonly connection: ClusterConnection;
  list(apiVersion: string, kind: string): Promise<KubernetesObject[]>;
  /** Creates or replaces an object. */
  put?(object: KubernetesObject): void;
}

function withPlacesInObject(object: KubernetesObject, places: Scene['places']): KubernetesObject {
  if (object.kind !== 'Secret') return JSON.parse(withPlaces(JSON.stringify(object), places));
  const copy = cloneJson(object);
  if (!isObject(copy.data)) return copy;
  for (const [name, value] of Object.entries(copy.data)) {
    const text = withPlaces(Buffer.from(String(value), 'base64').toString('utf8'), places);
    copy.data[name] = Buffer.from(text).toString('base64');
  }
  return copy;
}

const worldOf = (
  { config = {}, secret = {}, rbac = {}, objects = [], places }: Scene,
  namespace: string,
): KubernetesObject[] => {
  const part = { 'app.kubernetes.io/part-of': 'argocd' };
  const own = [
    configMapOf('argocd-cm', { url: 'https://argocd.example.com', ...config }),
    configMapOf('argocd-rbac-cm', rbac),
    configMapOf('argocd-ssh-known-hosts-cm', { ssh_known_hosts: '' }),
    configMapOf('argocd-tls-certs-cm', {}),
    configMapOf('argocd-gpg-keys-cm', {}),
    secretOf(
      'argocd-secret',
      {
        'admin.password': PASSWORD_HASH,
        'admin.passwordMtime': '2020-01-01T00:00:00Z',
        'server.secretkey': SIGNATURE,
        ...secret,
      },
      part,
    ),
  ];
  const isReplaced = ({ kind, metadata }: KubernetesObject): boolean =>
    objects.some((other) => other.kind === kind && other.metadata?.name === metadata?.name);
  return [...own.filter((object) => !isReplaced(object)), ...objects].map((object) => ({
    ...withPlacesInObject(object, places),
    metadata: {
      namespace,
      creationTimestamp: '2024-01-01T00:00:00Z',
      ...cloneJson(object.metadata ?? {}),
    },
  }));
};

async function fakeCluster(t: TestContext, namespace: string, scene: Scene): Promise<TestCluster> {
  const cluster = await FakeApiServer.start(RESOURCES);
  t.after(() => cluster.close());
  cluster.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } });
  cluster.requireNamespaces = false;
  for (const object of worldOf(scene, namespace)) cluster.put(object);
  return {
    namespace,
    connection: cluster.connection,
    list: async (apiVersion, kind) =>
      cluster.list(apiVersion, kind).filter(({ metadata }) => metadata?.namespace === namespace),
    put: (object) => {
      cluster.put({ ...object, metadata: { ...object.metadata, namespace } });
    },
  };
}

const typeOf = (apiVersion: string, kind: string): ResourceType => {
  const { group, version } = parseApiVersion(apiVersion);
  const found = RESOURCES.find((resource) => resource.group === group && resource.kind === kind);
  if (found === undefined) throw new Error(`unknown kind ${kind}`);
  return { group, version, name: found.name, namespaced: found.namespaced };
};

/** A new namespace of a real cluster with the objects of a scene. */
export async function realCluster(t: TestContext, namespace: string, scene: Scene): Promise<TestCluster> {
  const client = clusterClient();
  const clear = async (): Promise<void> => {
    // Nobody is there to do what these finalizers wait for.
    for (const kind of ['AppProject', 'Application']) {
      const type = typeOf('argoproj.io/v1alpha1', kind);
      for (const { metadata } of (await client.list(type, { namespace })).items)
        if (metadata?.finalizers)
          await client.patch(
            type,
            metadata.name ?? '',
            'merge',
            { metadata: { finalizers: null } },
            { namespace },
          );
    }
    await deleteNamespace(client, namespace);
  };
  t.after(async () => {
    await clear();
    await client.close();
  });
  await clear();
  await createNamespace(client, namespace);
  for (const object of worldOf(scene, namespace))
    await client.create(typeOf(object.apiVersion ?? '', object.kind ?? ''), object, { namespace });
  return {
    namespace,
    connection: clusterConnection(),
    list: async (apiVersion, kind) =>
      (await client.list(typeOf(apiVersion, kind), { namespace })).items.map((item) => ({
        ...item,
        apiVersion,
        kind,
      })),
  };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Sends a request exactly as given, which `fetch` would not do. */
export function send(
  url: string,
  step: Step,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const { as, method = 'GET', path = '/', body, headers = {} } = step;
  const { hostname, port } = new URL(url);
  const payload = typeof body === 'string' ? body : body === undefined ? undefined : stringifyJson(body);
  return new Promise((resolve, reject) => {
    const request = sendRequest(
      {
        hostname,
        port,
        method,
        path,
        agent: false,
        timeout: 20_000,
        headers: {
          ...(as !== undefined && { authorization: `Bearer ${tokenOf(as)}` }),
          ...(method !== 'GET' && { 'content-type': 'application/json' }),
          ...(payload !== undefined && { 'content-length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (response) => {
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
      },
    );
    request.on('timeout', () => request.destroy(new Error(`no answer to ${method} ${path}`)));
    request.on('error', reject);
    request.end(payload);
  });
}

const IGNORED_HEADERS = ['date', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'vary'];

/** What the cluster itself decides. */
const CLUSTER_FIELDS = new Set(['managedFields', 'resourceVersion', 'generation', 'configHash']);

function withoutClusterFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutClusterFields);
  if (!isObject(value)) return value;
  const kept = Object.entries(value).filter(([name]) => !CLUSTER_FIELDS.has(name));
  return Object.fromEntries(kept.map(([name, child]) => [name, withoutClusterFields(child)]));
}

/** Replaces what is different in every run. */
function stable<T>(value: T, places: Readonly<Record<string, string>>): T {
  let text = stringifyJson(withoutClusterFields(value));
  for (const [name, place] of Object.entries(places)) text = text.replaceAll(place, name);
  text = text
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\$2[ab]\$\d\d\$[\w./]{53}/g, '<password>')
    .replace(/20[2-9]\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (time) => (time < '2026' ? time : '<time>'))
    .replace(/"name":"([^"]+)\.[0-9a-f]{16}"/g, '"name":"$1.<event>"')
    // Part of the name is a hash of the address.
    .replace(/"(cluster-127\.0\.0\.1|repo|creds)-\d+"/g, '"$1-<hash>"')
    .replace(/"creationTimestamp":"[^"]*"/g, '"creationTimestamp":"<time>"')
    // The tokens of accounts are JSON in a text.
    .replace(/"(iat|exp|issuedAt|expiresAt)(\\?)":"?1[789]\d{8}"?/g, (all, name, slash) =>
      all.includes('1700000000') ? all : `"${name}${slash}":${slash}"<time>${slash}"`,
    );
  return parseJson(text) as T;
}

/** Runs the client for a user, and returns what it prints as the body and its exit code as the status. */
function runClient(url: string, { as, command = [], input = '' }: Step, home: string): Promise<Answer> {
  const connection = ['--plaintext', '--config', join(home, 'config')];
  if (command[0] === 'login') connection.push(new URL(url).host);
  else connection.push('--server', new URL(url).host);
  const token = as === undefined ? [] : ['--auth-token', tokenOf(as)];
  return new Promise((resolve, reject) => {
    const child = spawn(ORIGINAL, [...command, ...connection, ...token], {
      env: { PATH: process.env['PATH'], HOME: home },
      timeout: 30_000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status: status ?? -1, headers: {}, body: output }));
    child.stdin.end(input);
  });
}

/** Sends all requests, one after the other. */
/** Tokens of projects are ordered by the second in which they were made. */
const withSortedTokens = (object: KubernetesObject): KubernetesObject =>
  JSON.parse(JSON.stringify(object), (_, value: unknown) =>
    Array.isArray(value) && value.every((item) => isObject(item) && 'iat' in item)
      ? value
          .map((item) => JSON.stringify(item))
          .sort()
          .map((item) => JSON.parse(item))
      : value,
  );

async function play(
  { url, metricsUrl }: Addresses,
  scene: Scene,
  cluster: TestCluster,
  pauseMs: number,
): Promise<Outcome> {
  const places = { ...scene.places, '<server>': url };
  const answers: Answer[] = [];
  const home = temporaryDirectory();
  for (const step of scene.steps) {
    const ready = await prepared(step, scene, cluster);
    if (step.command) {
      answers.push(stable(await runClient(url, ready, home), { ...places, '<address>': new URL(url).host }));
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
      continue;
    }
    const { status, headers, body } = await send(step.isForMetrics ? metricsUrl : url, ready);
    const plain = headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
    const text = plain.toString('utf8');
    const isJson = String(headers['content-type']).startsWith('application/json') && text !== '';
    const kept = Object.entries(headers).filter(([name]) => !IGNORED_HEADERS.includes(name));
    answers.push(
      stable(
        {
          status,
          headers: Object.fromEntries(kept) as Answer['headers'],
          body: isJson ? parseJson(text) : text,
        },
        places,
      ),
    );
    // Informers take a moment to see a change.
    if (step.method !== undefined && step.method !== 'GET')
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  // Some things are written after the answer.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const objects: Record<string, KubernetesObject[]> = {};
  for (const kind of ['Secret', 'ConfigMap', 'ServiceAccount', 'Event'])
    objects[kind] = (await cluster.list('v1', kind)).filter(isOurs);
  for (const kind of ['AppProject', 'Application'])
    objects[kind] = await cluster.list('argoproj.io/v1alpha1', kind);
  for (const [kind, list] of Object.entries(objects))
    objects[kind] = sorted(stable(list.map(comparable), places).map(withSortedTokens));
  return { answers, objects };
}

/** False for what Kubernetes puts into every namespace. */
const isOurs = ({ kind, metadata }: KubernetesObject): boolean =>
  metadata?.name !== 'kube-root-ca.crt' && !(kind === 'ServiceAccount' && metadata?.name === 'default');

/** Objects with their texts in a fixed order, as events have random names. */
const sorted = (objects: KubernetesObject[]): KubernetesObject[] =>
  objects
    .map((object) => ({ object, text: stringifyJson(object) }))
    .sort((a, b) => (a.text < b.text ? -1 : 1))
    .map(({ object }) => object);

const withPlaces = (text: string, places: Scene['places'] = {}): string =>
  Object.entries(places).reduce((result, [name, place]) => result.replaceAll(name, place), text);

/** Fills in addresses, and the current version of a project for `@version:<name>`. */
async function prepared(step: Step, { places }: Scene, cluster: TestCluster): Promise<Step> {
  let text = withPlaces(JSON.stringify(step), places);
  if (text.includes('@version:'))
    for (const { metadata } of await cluster.list('argoproj.io/v1alpha1', 'AppProject'))
      text = text.replaceAll(`@version:${metadata?.name}"`, `${metadata?.resourceVersion}"`);
  return JSON.parse(text) as Step;
}

/** An object without what the cluster adds, and secrets as texts. */
function comparable(object: KubernetesObject): KubernetesObject {
  const { uid: _, creationTimestamp: _created, ...metadata } = object.metadata ?? {};
  const copy: KubernetesObject = { ...object, metadata };
  // Kubernetes adds or removes these.
  if (object.type === 'Opaque') delete copy.type;
  for (const owner of [copy, metadata])
    for (const [name, value] of Object.entries(owner))
      if (stringifyJson(value ?? '') === '{}') Reflect.deleteProperty(owner, name);
  if (object.kind === 'Secret')
    copy.data = Object.fromEntries(
      Object.entries((object.data ?? {}) as Record<string, string>)
        .map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')])
        // The original writes this for an account without tokens.
        .filter(([, text]) => text !== 'null'),
    );
  if (object.kind === 'Event') {
    delete metadata.name;
    const involved = { ...(object.involvedObject as JsonObject) };
    delete involved.uid;
    copy.involvedObject = involved;
    for (const name of ['eventTime', 'reportingComponent', 'reportingInstance'])
      if (!copy[name]) delete copy[name];
  }
  return copy;
}

const cacheOptions = (redis: string | undefined): CacheOptions => {
  const options = cacheOptionsFromEnv(redis === undefined ? {} : { REDIS_SERVER: redis });
  return redis === undefined ? { ...options, redis: undefined } : options;
};

/** Starts a program and resolves when a port answers. */
async function startProgram(
  t: TestContext,
  file: string,
  args: readonly string[],
  port: number,
  env: Record<string, string> = {},
): Promise<ChildProcess> {
  const child = spawn(file, args, {
    env: { PATH: `/opt/oracle/bin:${process.env['PATH']}`, HOME: temporaryDirectory(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-20_000);
      if (process.env['SHOW_LOG']) process.stderr.write(chunk);
    });
  child.on('exit', (code) => {
    if (code !== null) process.stderr.write(`${file} ended with code ${code}:\n${log}\n`);
  });
  const kill = (): void => void child.kill('SIGKILL');
  t.after(kill);
  process.once('exit', kill);
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 300)
      throw new Error(`${file} ${args.join(' ')} failed:\n${log}`);
    if (await canConnect(port)) return child;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function canConnect(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch (error) {
    // Redis and gRPC answer with something else than HTTP/1.
    return (
      !String((error as Error).cause).includes('ECONNREFUSED') && (error as Error).name !== 'TimeoutError'
    );
  }
}

// Else the programs would stay when a test is stopped.
process.once('SIGTERM', () => process.exit(1));

const ORIGINAL_NAME = 'ARGOCD_BINARY_NAME';

/** Starts the original with everything that it needs. Returns its URL. */
export async function startOriginal(t: TestContext, scene: Scene, cluster: TestCluster): Promise<Addresses> {
  const [redis, repo, repoMetrics, port, metricsPort] = await Promise.all(
    Array.from({ length: 5 }, freePort),
  );
  const directory = temporaryDirectory();
  const env: Record<string, string> = {
    ARGOCD_GNUPGHOME: join(directory, 'gnupg'),
    TMPDIR: directory,
  };
  mkdirSync(join(directory, 'gnupg'), { mode: 0o700 });
  for (const name of ['TLS', 'SSH', 'GPG']) {
    env[`ARGOCD_${name}_DATA_PATH`] = join(directory, name);
    mkdirSync(join(directory, name));
  }
  await startProgram(
    t,
    '/usr/bin/redis-server',
    ['--port', `${redis}`, '--save', '', '--dir', directory],
    redis ?? 0,
  );
  if (scene.prepare) {
    const cache = await openCache(cacheOptions(`127.0.0.1:${redis}`));
    await scene.prepare(cache.appState);
    await cache.close();
  }
  await startProgram(
    t,
    ORIGINAL,
    [
      '--redis',
      `127.0.0.1:${redis}`,
      '--port',
      `${repo}`,
      '--metrics-port',
      `${repoMetrics}`,
      '--disable-tls',
      '--client-ca-path',
      '',
    ],
    repo ?? 0,
    { ...env, ARGOCD_GPG_ENABLED: 'false', [ORIGINAL_NAME]: 'argocd-repo-server' },
  );
  await startProgram(
    t,
    scene.hasUi ? `${ORIGINAL}-ui` : ORIGINAL,
    [
      ...['--redis', `127.0.0.1:${redis}`, '--repo-server', `127.0.0.1:${repo}`, '--repo-server-plaintext'],
      ...[
        '--kubeconfig',
        process.env['KUBECONFIG_TEST'] ?? '',
        '--namespace',
        cluster.namespace,
        '--insecure',
        '--address',
        '127.0.0.1',
      ],
      ...['--port', `${port}`, '--metrics-port', `${metricsPort}`, '--staticassets', join(directory, 'none')],
      ...(scene.flags ?? []).map((flag) => withPlaces(flag, scene.places)),
    ],
    port ?? 0,
    { ...env, [ORIGINAL_NAME]: 'argocd-server' },
  );
  return { url: `http://127.0.0.1:${port}`, metricsUrl: `http://127.0.0.1:${metricsPort}` };
}

/** Logs to standard error when `SHOW_LOG` is set. */
const showLogger = (): Logger => {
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
};

/** Starts our server. */
export async function startOurs(t: TestContext, scene: Scene, cluster: TestCluster): Promise<ApiServer> {
  const logger = showLogger();
  const metrics = scene.options?.metrics;
  const kube = new KubeClient(cluster.connection, metrics && { metrics: metrics.clients });
  const cache = await openCache(cacheOptions(undefined));
  await scene.prepare?.(cache.appState);
  const settings = await SettingsManager.open(kubeObjectSource(kube, cluster.namespace), { logger });
  const database = await Database.open(settings, { getServerVersion: async () => 'v1.37.4' });
  const repoService = await RepoServer.start({ logger });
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
    ...scene.options,
  });
  t.after(async () => {
    await server.close();
    await repoService.close();
    await settings.close();
    await cache.close();
    await kube.close();
  });
  return server;
}

/** Our server for a scene, for tests that do more than to compare answers. */
export async function serveScene(
  t: TestContext,
  scene: Omit<Scene, 'steps'> = {},
): Promise<{
  server: ApiServer;
  url: string;
  list: TestCluster['list'];
  put(object: KubernetesObject): void;
}> {
  const cluster = await fakeCluster(t, 'argocd', { ...scene, steps: [] });
  const server = await startOurs(t, { ...scene, steps: [] }, cluster);
  const scheme = scene.options?.insecure === false ? 'https' : 'http';
  return {
    server,
    url: `${scheme}://127.0.0.1:${server.port}`,
    list: cluster.list,
    put: (object) => cluster.put?.(object),
  };
}

interface Recording {
  readonly sceneSha256: string;
  readonly outcome: Outcome;
}

/** What the original does in a scene, recorded or live. */
async function originalOutcome(t: TestContext, name: string, scene: Scene): Promise<Outcome> {
  const file = join(FIXTURES, `${name}.json.gz`);
  const { places: _, ...rest } = scene;
  const described = stringifyJson({ ...rest, prepare: String(scene.prepare), options: undefined });
  const sceneSha256 = createHash('sha256').update(described).digest('hex');
  if (process.env['RECORD']) {
    const cluster = await realCluster(t, `srv-${name}`, scene);
    const outcome = await play(await startOriginal(t, scene, cluster), scene, cluster, 100);
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(file, gzipSync(stringifyJson({ sceneSha256, outcome }), { level: 9 }));
    return outcome;
  }
  if (!existsSync(file)) throw new Error(`missing fixture ${file}: run the test with RECORD=1`);
  const recording = parseJson(gunzipSync(readFileSync(file)).toString('utf8')) as unknown as Recording;
  if (recording.sceneSha256 !== sceneSha256)
    throw new Error(`the scene ${name} changed since the fixture was recorded: run the test with RECORD=1`);
  return recording.outcome;
}

/**
 * Plays a scene with both servers and compares everything. `adjust` removes from both answers what does not have to be
 * the same; each use needs a reason.
 */
export async function compareScene(
  t: TestContext,
  name: string,
  scene: Scene,
  adjust: (answer: Answer, step: Step) => Answer = (answer) => answer,
): Promise<void> {
  const expected = await originalOutcome(t, name, scene);
  const startCluster = process.env['LIVE'] ? realCluster : fakeCluster;
  const cluster = await startCluster(t, `srv-${name}`, scene);
  const server = await startOurs(t, scene, cluster);
  const actual = await play(
    { url: `http://127.0.0.1:${server.port}`, metricsUrl: `http://127.0.0.1:${server.metricsPort}` },
    scene,
    cluster,
    process.env['LIVE'] ? 100 : 25,
  );
  // The scenes have this word in all credentials.
  assert.doesNotMatch(stringifyJson(actual.answers), /hidden/, 'an answer contains a secret');
  const problems: string[] = [];
  const check = (what: string, ours: unknown, theirs: unknown): void => {
    try {
      assert.deepEqual(ours, theirs);
    } catch (error) {
      problems.push(`${what}\n${(error as Error).message}`);
    }
  };
  for (const [index, step] of scene.steps.entries()) {
    const theirs = expected.answers[index];
    assert.ok(theirs);
    const { as = 'nobody', method = 'GET', command } = step;
    const path = command?.join(' ') ?? step.path;
    const ours = actual.answers[index];
    assert.ok(ours);
    check(`${index}: ${method} ${path} as ${as}`, adjust(ours, step), adjust(theirs, step));
  }
  for (const [kind, objects] of Object.entries(expected.objects)) check(kind, actual.objects[kind], objects);
  assert.equal(problems.length, 0, `\n${problems.join('\n\n')}`);
}
