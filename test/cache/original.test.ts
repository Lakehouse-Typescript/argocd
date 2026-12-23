/**
 * The original and we share one Redis: the same steps leave the same entries and messages, and each side reads what the
 * other has written. `SEED=n` tries other data, also compressed by us, and lets both run at the same time.
 */
import { deepEqual, equal, ok } from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { type TestContext, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { OracleCall } from '../../scripts/oracle.ts';
import type { ApplicationTree, ClusterInfo, ConnectionState, ResourceDiff } from '../../src/api/types.ts';
import { sleep } from '../../src/async.ts';
import { SharedTokenStorage } from '../../src/auth/token-storage.ts';
import {
  cacheOptionsFromEnv,
  type OpenCache,
  openCache,
  type RedisCompression,
} from '../../src/cache/index.ts';
import { formatDuration } from '../../src/duration.ts';
import { ArgoError } from '../../src/errors.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { cacheKeys, RepoCache } from '../../src/repo/repo-cache.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { needsRedis, startRedis, until } from './support.ts';

const ORACLE = '/opt/oracle/bin/oracle-cachesrv';
const ask = (name: string, calls: OracleCall[]) => originalAnswers(`cache/${name}`, calls, ORACLE);

interface Step {
  op: string;
  key: string;
  project?: string;
  value?: unknown;
  ttlMs?: number;
}

interface Settings {
  compression: RedisCompression;
  keyPrefix: string;
  treeShardSize: number;
  twoLevel: boolean;
}

/** An entry of Redis; the data is in base64. */
interface Entry {
  data: string;
  ttlMs: number;
}

interface Session {
  results: { value?: unknown; error?: string }[];
  entries: Record<string, Entry>;
  published: [string, string][];
}

// Data: all fields that Go always writes are there, so that both sides must write the same

const random = new Random(SEED);
const TEXTS = [
  'guestbook',
  'a b',
  'grün',
  '<&>',
  '"\\',
  '\u2028',
  'x|y',
  '\n',
  '🚢',
  '__proto__',
  'constructor',
];
const text = (): string => random.pick(TEXTS) + random.int(5);
const maybe = <T>(name: string, make: () => T): Record<string, T> =>
  random.chance(0.5) ? { [name]: make() } : {};
const list = <T>(size: number, make: () => T): T[] => Array.from({ length: size }, make);
const labels = (): Record<string, string> => ({ [`${text()}`]: text(), app: text() });
const time = (): string => new Date(1.7e12 + random.int(1e9) * 1000).toISOString().replace('.000Z', 'Z');

const reference = () => ({
  ...maybe('group', () => random.pick(['apps', 'example.com'])),
  ...maybe('version', () => 'v1'),
  kind: random.pick(['Pod', 'Deployment', 'Service']),
  ...maybe('namespace', () => random.pick(['default', 'guestbook'])),
  name: text(),
  ...maybe('uid', text),
});

const node = () => ({
  ...reference(),
  ...maybe('parentRefs', () => list(1 + random.int(2), reference)),
  ...maybe('info', () => [{ name: text(), value: text() }]),
  ...maybe('networkingInfo', () => ({
    labels: labels(),
    ingress: [{ ip: '192.0.2.1' }],
    externalURLs: [text()],
  })),
  ...maybe('resourceVersion', () => String(random.int(1e6))),
  ...maybe('images', () => list(1 + random.int(3), text)),
  ...maybe('health', () => ({ status: 'Healthy', message: text() })),
  ...maybe('createdAt', time),
});

const systemInfo = () => ({
  ...{ machineID: text(), systemUUID: '', bootID: '', kernelVersion: text(), osImage: '' },
  ...{ containerRuntimeVersion: '', kubeletVersion: '', kubeProxyVersion: '', operatingSystem: 'linux' },
  architecture: random.pick(['amd64', 'arm64']),
});

const host = () => ({
  name: text(),
  ...maybe('resourcesInfo', () => [
    { resourceName: 'cpu', requestedByApp: random.int(1e9), capacity: 2 ** 40 },
  ]),
  systemInfo: systemInfo(),
  ...maybe('labels', labels),
});

/** Names are made unique, as the original's order of equal ones is random. */
const unique = <T extends { name: string }>(items: T[]): T[] =>
  items.map((item, index) => ({ ...item, name: `${item.name}-${index}` }));

const tree = () => ({
  ...maybe('nodes', () => unique(list(1 + random.int(12), node))),
  ...maybe('orphanedNodes', () => unique(list(1 + random.int(5), node))),
  ...maybe('hosts', () => unique(list(1 + random.int(4), host))),
});

const difference = () => ({
  kind: 'ConfigMap',
  name: text(),
  ...maybe('group', text),
  ...maybe('namespace', text),
  ...maybe('targetState', () => stringifyJson({ metadata: { name: text() } })),
  ...maybe('liveState', () => 'null'),
  ...maybe('normalizedLiveState', () => stringifyJson({ data: labels() })),
  ...maybe('predictedLiveState', text),
  ...maybe('hook', () => true),
  ...maybe('modified', () => true),
  ...maybe('resourceVersion', text),
});

const connection = () => ({
  status: random.pick(['Successful', 'Failed', 'Unknown']),
  message: random.pick(['', text()]),
  attemptedAt: random.pick([null, time()]),
});

const cluster = () => ({
  connectionState: connection(),
  ...maybe('serverVersion', () => '1.37'),
  cacheInfo: { ...maybe('resourcesCount', () => 1 + random.int(1e6)), ...maybe('lastCacheSyncTime', time) },
  applicationsCount: random.int(100),
  ...maybe('apiVersions', () => ['apps/v1', 'v1']),
});

/** What is stored: writes, some of them again, some deletions. */
function makeWrites(): Step[] {
  const steps: Step[] = [];
  for (const key of ['guestbook', 'argocd_grün', 'with space']) {
    const kinds: Step[] = [
      { op: 'setTree', key, value: tree() },
      { op: 'setManagedResources', key, value: unique(list(random.int(6), difference)) },
      { op: 'setClusterInfo', key: `https://${key}.example.com`, value: cluster() },
      {
        op: 'setConnectionState',
        key: `https://git.example.com/${key}`,
        project: 'default',
        value: connection(),
      },
      { op: 'setConnectionState', key: `https://git.example.com/${key}`, project: '', value: connection() },
    ];
    for (const step of kinds) {
      steps.push(step);
      if (random.chance(0.2)) steps.push(step);
      if (random.chance(0.1)) steps.push({ op: step.op, key, project: step.project ?? '', value: null });
    }
  }
  steps.push(
    { op: 'setItem', key: 'item', value: { b: [1, 'x', null], a: TEXTS }, ttlMs: 90_000 },
    { op: 'setItemIfAbsent', key: 'item', value: 'other', ttlMs: 60_000 },
    { op: 'setItemIfAbsent', key: 'lock', value: [['locked', 'id']], ttlMs: 10_000 },
    { op: 'setItem', key: 'old', value: 'moved', ttlMs: 60_000 },
    { op: 'renameItem', key: 'old', project: 'new', ttlMs: 3_600_000 },
    { op: 'setItem', key: 'gone', value: 1, ttlMs: 60_000 },
    { op: 'deleteItem', key: 'gone' },
    { op: 'setRaw', key: 'userinfo_response_x', value: 'c2VjcmV0', ttlMs: 300_000 },
    { op: 'revokeToken', key: 'token-id', ttlMs: 500_000 },
  );
  return steps;
}

const makeReads = (writes: Step[]): Step[] => {
  const reads = writes
    .filter(({ op }) => /^set(Tree|Managed|Cluster|Conn)/.test(op))
    .map(({ op, key, project = '' }) => ({ op: op.replace('set', 'get'), key, project }));
  return [
    ...reads,
    ...['item', 'lock', 'old', 'new', 'gone'].map((key) => ({ op: 'getItem', key })),
    { op: 'getRaw', key: 'userinfo_response_x' },
    { op: 'getTree', key: 'unknown' },
  ];
};

const SETTINGS: Settings[] = (['none', 'gzip'] as const).flatMap((compression) =>
  [0, 1, 3, 1000].map((treeShardSize) => ({
    compression,
    treeShardSize,
    keyPrefix: treeShardSize === 1 ? 'argocd-dev:' : '',
    twoLevel: treeShardSize === 3,
  })),
);

const CASES = SETTINGS.map((settings) => {
  const writes = makeWrites();
  return { settings, writes, reads: makeReads(writes) };
});

const sessionCall = (
  { compression, keyPrefix, treeShardSize, twoLevel }: Settings,
  steps: Step[],
  load: Record<string, Entry> = {},
): OracleCall => ({
  op: 'session',
  p: {
    env: { REDIS_COMPRESSION: compression, ARGOCD_REDIS_KEY_PREFIX: keyPrefix },
    ...{ treeShardSize, twoLevel, steps, load },
  },
});

function sessions(name: string, calls: OracleCall[]): Session[] {
  return ask(name, calls).map(({ result, error }) => {
    equal(error, undefined);
    return result as Session;
  });
}

// Our side

async function open(address: string, settings: Settings): Promise<OpenCache> {
  const options = cacheOptionsFromEnv({
    REDIS_SERVER: address,
    REDIS_COMPRESSION: settings.compression,
    ARGOCD_REDIS_KEY_PREFIX: settings.keyPrefix,
    ARGOCD_APPLICATION_TREE_SHARD_SIZE: String(settings.treeShardSize),
  });
  return openCache(options, { isTwoLevel: settings.twoLevel });
}

/** Does a step like the original. A value of `null` means that there is none. */
async function run(cache: OpenCache, step: Step): Promise<unknown> {
  const { op, key, project = '', value, ttlMs = 0 } = step;
  const { appState, items, client, redis } = cache;
  const given = value ?? undefined;
  const parsed = (json: string | undefined): unknown => json && parseJson(json);
  switch (op) {
    case 'setTree':
      return appState.setResourcesTree(key, given as ApplicationTree | undefined);
    case 'getTree':
      return appState.getResourcesTree(key);
    case 'setManagedResources':
      return appState.setManagedResources(key, given as ResourceDiff[] | undefined);
    case 'getManagedResources':
      return appState.getManagedResources(key);
    case 'setClusterInfo':
      return appState.setClusterInfo(key, given as ClusterInfo | undefined);
    case 'getClusterInfo':
      return appState.getClusterInfo(key);
    case 'setConnectionState':
      return appState.setRepoConnectionState(key, project, given as ConnectionState | undefined);
    case 'getConnectionState':
      return appState.getRepoConnectionState(key, project);
    case 'setItem':
      return items.set(key, stringifyJson(value), ttlMs);
    case 'setItemIfAbsent':
      return items.setIfAbsent(key, stringifyJson(value), ttlMs);
    case 'getItem':
      return parsed(await items.get(key));
    case 'deleteItem':
      return items.delete(key);
    case 'renameItem':
      return items.rename(key, project, ttlMs);
    case 'setRaw':
      return client.set(key, stringifyJson(value), ttlMs);
    case 'getRaw':
      return parsed(await client.get(key));
    case 'revokeToken':
      if (redis) await new SharedTokenStorage(redis).revoke(key, ttlMs);
      return undefined;
    default:
      throw new Error(`unknown step ${op}`);
  }
}

const decode = (key: string, data: Buffer): string => String(key.endsWith('.gz') ? gunzipSync(data) : data);

/** Entries with readable values; the name of the marker is random. */
const readable = (entries: Record<string, Entry>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entries).map(([key, { data, ttlMs }]) => {
      const json = decode(key, Buffer.from(data, 'base64'));
      if (key.includes('twolevelclient|marker|')) {
        ok(key.replace(/\.gz$/, '').endsWith(JSON.parse(json)));
        return [key.replace(/\|[-0-9a-f]{36}/, ''), { ttlMs }];
      }
      ok(json === '' || json.endsWith('\n'));
      return [key, { ttlMs, value: json === '' ? '' : parseJson(json) }];
    }),
  );

/** Everything in a Redis. Time that has passed is added to the lifetimes, which are whole seconds here. */
async function allEntries({ redis }: OpenCache, address: string): Promise<Record<string, Entry>> {
  const entries: Record<string, Entry> = {};
  for (const key of (await redis?.keys('')) ?? []) {
    const ttl = Number(execFileSync('redis-cli', ['-u', `redis://${address}`, 'pttl', key]));
    const data = (await redis?.get(key)) ?? Buffer.alloc(0);
    entries[key] = { data: data.toString('base64'), ttlMs: Math.ceil(ttl / 10_000) * 10_000 };
  }
  return entries;
}

test('the same steps leave the same entries, and we read those of the original', needsRedis, async (t) => {
  const answers = sessions(
    'written',
    CASES.map(({ settings, writes, reads }) => sessionCall(settings, [...writes, ...reads])),
  );
  for (const [index, { settings, writes, reads }] of CASES.entries()) {
    const theirs = answers[index];
    if (!theirs) throw new Error('no answer');
    const { address } = await startRedis(t);
    const ours = await open(address, settings);
    const listener = await open(address, settings);
    t.after(() => Promise.all([ours.close(), listener.close()]));
    const published: [string, string][] = [];
    let subscriptions = 0;
    const channels = [...new Set(theirs.published.map(([channel]) => channel))];
    for (const channel of channels)
      listener.pubSub
        .subscribe(
          channel,
          (message) => published.push([channel, message]),
          t.signal,
          () => subscriptions++,
        )
        .catch(() => {});
    await until(() => subscriptions === channels.length);

    for (const step of writes) await run(ours, step);
    deepEqual(readable(await allEntries(ours, address)), readable(theirs.entries), JSON.stringify(settings));
    await until(() => published.length === theirs.published.length);
    deepEqual(published, theirs.published);

    // Now only what the original has written.
    for (const key of (await ours.redis?.keys('')) ?? []) await ours.redis?.delete(key);
    for (const [key, { data, ttlMs }] of Object.entries(theirs.entries))
      await ours.redis?.set(key, Buffer.from(data, 'base64'), ttlMs);
    const results = theirs.results.slice(writes.length);
    for (const [at, step] of reads.entries()) {
      const { value, error } = results[at] ?? {};
      deepEqual(await run(listener, step), value, JSON.stringify(step));
      if (error !== undefined) equal(error, 'cache: key is missing');
    }
    for (const step of writes)
      if (step.op === 'revokeToken' && ours.redis) {
        const storage = new SharedTokenStorage(ours.redis);
        await storage.start();
        ok(storage.isRevoked(step.key));
        await storage.close();
      }
  }
});

test('the original reads our entries', needsRedis, async (t) => {
  // Other versions of Node may compress differently, so only live runs try that.
  const cases = CASES.filter(({ settings }) => process.env.SEED || settings.compression === 'none');
  const calls: OracleCall[] = [];
  const expected: unknown[][] = [];
  for (const { settings, writes, reads } of cases) {
    const { address } = await startRedis(t);
    const ours = await open(address, { ...settings, twoLevel: false });
    t.after(() => ours.close());
    for (const step of writes) await run(ours, step);
    const token = { op: 'isTokenRevoked', key: 'token-id' };
    calls.push(
      sessionCall({ ...settings, twoLevel: false }, [...reads, token], await allEntries(ours, address)),
    );
    const values: unknown[] = [];
    for (const step of reads) values.push(await run(ours, step));
    expected.push([...values, true]);
  }
  for (const [index, { results }] of sessions('read', calls).entries())
    for (const [at, { value, error }] of results.entries()) {
      deepEqual(value, expected[index]?.[at], `${stringifyJson(cases[index]?.reads[at])} ${error}`);
      if (error !== undefined) equal(error, 'cache: key is missing');
    }
});

test('results of the repo server', needsRedis, async (t) => {
  const repo = 'https://git.example.com/guestbook';
  const revision = 'a'.repeat(40);
  const references = [
    ['HEAD', 'ref: refs/heads/main'],
    ['refs/heads/main', revision],
  ];
  const apps = { 'charts/web': 'Helm', '.': 'Directory' };
  const metadata = {
    author: 'A <a@example.com>',
    date: '2024-01-02T03:04:05Z',
    tags: ['v1'],
    message: 'x\n',
  };
  const settings: Settings = { compression: 'gzip', keyPrefix: '', treeShardSize: 0, twoLevel: false };
  const writes: Step[] = [
    { op: 'setGitReferences', key: repo, value: references },
    { op: 'setApps', key: repo, project: revision, value: apps },
    { op: 'setRevisionMetadata', key: repo, project: revision, value: metadata },
  ];
  const [theirs] = sessions('repo', [sessionCall(settings, writes)]);
  const { address } = await startRedis(t);
  const cache = await open(address, settings);
  t.after(() => cache.close());
  for (const [key, { data, ttlMs }] of Object.entries(theirs?.entries ?? {}))
    await cache.redis?.set(key, Buffer.from(data, 'base64'), ttlMs);
  const ours = new RepoCache(cache.items);
  deepEqual((await ours.get(repo)).references, [
    { name: 'HEAD', target: 'refs/heads/main' },
    { name: 'refs/heads/main', hash: revision },
  ]);
  deepEqual(await ours.recall(cacheKeys.apps(repo, revision)), apps);
  deepEqual(await ours.recall(cacheKeys.revisionMetadata(repo, revision)), metadata);
  // And back: writing the same leaves the same entries.
  await ours.set(repo, (await ours.get(repo)).references ?? []);
  await ours.remember(cacheKeys.apps(repo, revision), apps);
  await ours.remember(cacheKeys.revisionMetadata(repo, revision), metadata);
  deepEqual(readable(await allEntries(cache, address)), readable(theirs?.entries ?? {}));
});

test('settings are read like the original reads them', () => {
  const environments: Record<string, string>[] = [
    {},
    { REDIS_SERVER: 'redis.example.com:6380' },
    { REDIS_SENTINEL_HOSTS: 'a.example.com:1, b.example.com:2', REDIS_SENTINEL_MASTER: 'argocd' },
    { REDIS_USERNAME: 'me', REDIS_PASSWORD: 'secret', REDIS_SENTINEL_PASSWORD: 'other' },
    ...['0', '1', '10', '-1', 'x', '2147483647', '2147483648'].flatMap((value) => [
      { REDISDB: value },
      { REDIS_RETRY_COUNT: value },
    ]),
    ...['none', 'gzip', 'GZIP', 'zstd'].map((value) => ({ REDIS_COMPRESSION: value })),
    ...['0', '1h30m', '10h', '10h1s', '7d', '-1h', '5', 'x', '100ms'].flatMap((value) => [
      { ARGOCD_DEFAULT_CACHE_EXPIRATION: value },
      { ARGOCD_APP_STATE_CACHE_EXPIRATION: value },
      { ARGOCD_SERVER_CONNECTION_STATUS_CACHE_EXPIRATION: value },
    ]),
  ];
  const own: Record<string, string> = {
    REPO_SERVER_REDIS_SERVER: 'other.example.com:1',
    REPO_SERVER_REDISDB: '4',
    REPO_SERVER_REDIS_COMPRESSION: 'none',
    REPO_SERVER_REDIS_SENTINEL_HOSTS: 'c.example.com:3',
    REPO_SERVER_REDIS_USERNAME: 'repo',
    REPO_SERVER_REDIS_PASSWORD: 'own',
    REPO_SERVER_REDIS_RETRY_COUNT: '9',
  };
  const cases = [
    ...environments.map((env) => ({ env, prefix: '' })),
    ...[{}, { REDIS_PASSWORD: 'secret' }, own, { ...own, REDIS_PASSWORD: 'secret' }].map((env) => ({
      env,
      prefix: 'repo-server-',
    })),
  ];
  const answers = ask(
    'options',
    cases.map(({ env, prefix }) => ({ op: 'options', p: { env, flagPrefix: prefix } })),
  );
  for (const [index, { env, prefix }] of cases.entries()) {
    const { result, error } = answers[index] ?? {};
    const context = JSON.stringify(env);
    let options: ReturnType<typeof cacheOptionsFromEnv>;
    try {
      options = cacheOptionsFromEnv(env, undefined, prefix.toUpperCase().replaceAll('-', '_'));
    } catch (problem) {
      ok(problem instanceof ArgoError);
      equal(problem.message, error, context);
      continue;
    }
    equal(error, undefined, context);
    const { redis } = options;
    if (!redis) throw new Error('no Redis');
    const { flags, ...client } = result as { flags: Record<string, unknown> };
    deepEqual(
      {
        address: redis.sentinels.length > 0 ? 'FailoverClient' : redis.address,
        database: redis.database,
        username: redis.username,
        password: redis.password,
        maxRetries: redis.maxRetries,
        readTimeout: '5s',
        tls: false,
      },
      client,
      context,
    );
    deepEqual(
      {
        'app-state-cache-expiration': formatDuration(options.appStateTtlMs),
        'connection-status-cache-expiration': formatDuration(options.connectionStateTtlMs),
        'default-cache-expiration': formatDuration(options.defaultTtlMs),
        redis: env.REDIS_SERVER ?? '',
        redisdb: String(redis.database),
        'redis-compress': options.compression,
        sentinel: redis.sentinels,
        sentinelmaster: redis.sentinelMaster,
      },
      flags,
      context,
    );
  }
});

/** The original at work in another process. */
class Original {
  readonly #child = spawn(ORACLE, { stdio: ['pipe', 'pipe', 'inherit'] });
  readonly #lines = createInterface(this.#child.stdout);

  async ask(op: string, p: unknown): Promise<unknown> {
    this.#child.stdin.write(`${stringifyJson({ op, p })}\n`);
    const [line] = await once(this.#lines, 'line');
    const { result, error } = parseJson(line) as { result?: unknown; error?: string };
    equal(error, undefined);
    return result;
  }

  async close(): Promise<void> {
    this.#child.kill();
    await once(this.#child, 'exit');
  }
}

const live = { skip: process.env.SEED ? false : 'needs the original: set SEED' };

test('both sides follow the changes of the other', live, async (t: TestContext) => {
  const { address } = await startRedis(t);
  const settings: Settings = { compression: 'gzip', keyPrefix: 'x:', treeShardSize: 2, twoLevel: true };
  const ours = await open(address, settings);
  const original = new Original();
  t.after(() => Promise.all([ours.close(), original.close()]));
  const env = { ARGOCD_REDIS_KEY_PREFIX: settings.keyPrefix };
  await original.ask('open', { env, flags: ['--redis', address], treeShardSize: 2, twoLevel: true });
  await original.ask('step', { op: 'watch', key: 'guestbook' });
  const value = { nodes: list(5, () => ({ kind: 'Pod', name: String(random.int(1e9)) })) };
  await ours.appState.setResourcesTree('guestbook', value);
  deepEqual(await original.ask('step', { op: 'awaitChange', key: 'guestbook' }), { value: true });

  let changes = 0;
  const reader = await open(address, { ...settings, twoLevel: false });
  t.after(() => reader.close());
  const stop = new AbortController();
  const following = reader.appState.onManagedResourcesChanged(
    'guestbook',
    async () => void changes++,
    stop.signal,
  );
  await sleep(100);
  await original.ask('step', { op: 'setTree', key: 'guestbook', value: { nodes: [{ name: 'theirs' }] } });
  await until(() => changes === 1);
  deepEqual(await reader.appState.getResourcesTree('guestbook'), {
    nodes: [{ name: 'theirs' }],
    shardsCount: 1,
  });
  stop.abort();
  await following;

  if (!reader.redis) throw new Error('no Redis');
  const tokens = new SharedTokenStorage(reader.redis);
  await tokens.start();
  await sleep(100);
  await original.ask('step', { op: 'revokeToken', key: 'theirs', ttlMs: 60_000 });
  await until(() => tokens.isRevoked('theirs'));
  await tokens.close();
});
