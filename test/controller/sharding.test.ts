/** The assignment of clusters to controllers compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application, Cluster } from '../../src/api/types.ts';
import { claimShard, shardOfHostname, updateMapping } from '../../src/controller/shard-mapping.ts';
import {
  ClusterSharding,
  distributeClusters,
  SHARDING_ALGORITHMS,
  type ShardingAlgorithm,
} from '../../src/controller/sharding.ts';
import { ArgoError } from '../../src/errors.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { createLogger } from '../../src/log.ts';
import type { ObjectSource } from '../../src/settings/object-source.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const random = new Random(SEED);

interface ShardsCase {
  clusters: { id: string; server: string; shard?: number }[];
  apps: Record<string, number>;
  replicas: number;
  algorithm: ShardingAlgorithm;
}

function shardsCase(): ShardsCase {
  const clusters = Array.from({ length: random.int(12) }, (_, index) => ({
    id: random.chance(0.95) ? `${random.int(1e9)}-${index}` : 'ключ',
    server: `https://cluster-${index}.example.com`,
    ...(random.chance(0.15) ? { shard: random.int(6) } : {}),
  }));
  const ids = new Set<string>();
  const unique = clusters.filter(({ id }) => !ids.has(id) && ids.add(id));
  if (random.chance(0.3)) unique.push({ id: '', server: 'https://kubernetes.default.svc' });
  const loads = random.pick([1, 5, 200]);
  return {
    clusters: unique,
    apps: Object.fromEntries(
      unique.filter(() => random.chance(0.7)).map(({ server }) => [server, 1 + random.int(loads)]),
    ),
    replicas: random.pick([0, 1, 2, 3, 5, 7]),
    algorithm: random.pick(SHARDING_ALGORITHMS),
  };
}

interface MappingCase {
  known: { shard: number; name: string; heartbeat?: number }[];
  hostname: string;
  replicas: number;
  shard: number;
}

const mappingCase = (replicas = 1 + random.int(4)): MappingCase => ({
  known: Array.from({ length: random.int(5) }, (_, shard) => ({
    shard,
    name: random.pick(['', 'pod-a', 'pod-b', 'pod-c']),
    ...(random.chance(0.8) ? { heartbeat: random.pick([5, 20, 40, 500]) } : {}),
  })),
  hostname: random.pick(['pod-a', 'pod-b', 'pod-x']),
  replicas,
  // The original does nothing at all with a number that is too high, see below.
  shard: random.chance(0.5) ? -1 : random.int(replicas),
});

const cluster = (server: string, more: Partial<Cluster> = {}): Cluster => ({
  server,
  name: '',
  config: { tlsClientConfig: { insecure: false } },
  ...more,
});
const application = (name: string, server: string): Application =>
  ({ metadata: { name, namespace: 'argocd' }, spec: { destination: { server } } }) as Application;

describe('sharding', () => {
  it('assigns clusters as the original does', async () => {
    const cases = Array.from({ length: 400 }, shardsCase);
    const expected = await originalAnswers(
      'controller/shards',
      cases.map((p) => ({ op: 'shards', p })),
      '/opt/oracle/bin/oracle-controller',
    );
    for (const [index, { clusters, apps, replicas, algorithm }] of cases.entries()) {
      const entries = clusters.map(({ id, server, ...rest }) => ({ id, cluster: cluster(server, rest) }));
      const shards = distributeClusters(entries, new Map(Object.entries(apps)), replicas, algorithm);
      assert.deepEqual({ result: Object.fromEntries(shards) }, expected[index], `case ${index}`);
    }
  });

  it('enters controllers into the mapping as the original does', async () => {
    const cases = Array.from({ length: 400 }, () => mappingCase());
    const expected = await originalAnswers(
      'controller/mapping',
      cases.map((p) => ({ op: 'mapping', p })),
      '/opt/oracle/bin/oracle-controller',
    );
    const timeAgo = (seconds: number): string =>
      new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d+/, '');
    for (const [index, { known, hostname, replicas, shard }] of cases.entries()) {
      const result = updateMapping(
        known.map(({ shard, name, heartbeat }) => ({
          ShardNumber: shard,
          ControllerName: name,
          HeartbeatTime: heartbeat === undefined ? null : timeAgo(heartbeat),
        })),
        { hostname, replicas, shard: shard < 0 ? undefined : shard, timeoutMs: 30_000 },
      );
      const entries = result.entries.map(({ ShardNumber, ControllerName, HeartbeatTime }) => ({
        shard: ShardNumber,
        name: ControllerName,
        // Timestamps have whole seconds.
        heartbeat: HeartbeatTime && Math.floor((Date.now() - Date.parse(HeartbeatTime)) / 1000 / 5) * 5,
      }));
      assert.deepEqual({ result: { shard: result.shard ?? -1, entries } }, expected[index], `case ${index}`);
    }
  });

  it('finds a shard for a controller whose number is too high', () => {
    const { entries, shard } = updateMapping([], { hostname: 'a', replicas: 2, shard: 5, timeoutMs: 30_000 });
    assert.equal(shard, 0);
    assert.equal(entries[0]?.ControllerName, 'a');
  });

  it('follows changes of clusters and applications', () => {
    const sharding = new ClusterSharding({ shard: 1, replicas: 2, algorithm: 'round-robin' });
    const [a, b] = [cluster('https://a'), cluster('https://b')];
    sharding.setCluster({ id: '1', cluster: a });
    sharding.setCluster({ id: '2', cluster: b });
    assert.equal(sharding.isManaged(b), true);
    assert.equal(sharding.isManagedServer('https://a'), false);
    assert.equal(sharding.isManagedServer('https://c'), undefined);
    assert.equal(sharding.isManaged(undefined), false, 'unknown clusters belong to the first controller');

    sharding.setCluster({ id: '2', cluster: { ...b, shard: 0 } });
    assert.equal(sharding.isManaged(b), false);
    sharding.setCluster({ id: '2', cluster: b });
    sharding.deleteCluster('https://a');
    assert.equal(sharding.isManaged(b), false, 'b is the first cluster now');
    assert.equal(sharding.assign(0), true);
    assert.equal(sharding.assign(0), false);
    assert.equal(sharding.isManaged(b), true);
    const annotations = { 'argocd.argoproj.io/skip-reconcile': 'true' };
    assert.equal(sharding.isManaged({ ...b, annotations }), false);
  });

  it('warns about a cluster for a controller that does not exist', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'warn', write: (line) => lines.push(line) });
    const sharding = new ClusterSharding({ replicas: 2, logger });
    sharding.setCluster({ id: '1', cluster: { ...cluster('https://a'), shard: 2 } });
    assert.equal(sharding.isManagedServer('https://a'), true, 'the first controller takes it');
    assert.equal(sharding.isManagedServer('https://a'), true);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /Specified cluster shard \(2\) for cluster: \S* is greater than/);
  });

  it('counts applications for consistent hashing only', () => {
    const sharding = new ClusterSharding({ replicas: 2, algorithm: 'consistent-hashing' });
    const servers = Array.from({ length: 6 }, (_, index) => `https://${index}`);
    for (const [id, server] of servers.entries())
      sharding.setCluster({ id: String(id), cluster: cluster(server) });
    const before = sharding.distribution;
    for (let index = 0; index < 50; index++) sharding.setApplication(application(`a${index}`, servers[0]!));
    const after = sharding.distribution;
    assert.notDeepEqual(before, after);
    sharding.setApplication(application('a1', servers[1]!));
    assert.equal(sharding.distribution, after, 'a changed application moves nothing');
    for (let index = 0; index < 50; index++)
      sharding.deleteApplication(application(`a${index}`, servers[0]!));
    assert.deepEqual(sharding.distribution, before);
  });

  it('reads shards from host names', () => {
    for (const [name, shard] of [
      ['argocd-application-controller-2', 2],
      ['controller-7f9c-x', 0],
      ['localhost', 0],
      ['12', 12],
    ] as const)
      assert.equal(shardOfHostname(name), shard, name);
  });
});

describe('claimShard', () => {
  /** Stores one ConfigMap and lets some of the writes fail. */
  function fakeSource(conflicts: number) {
    let stored: KubernetesObject | undefined;
    let failures = conflicts;
    const write = async (object: KubernetesObject): Promise<KubernetesObject> => {
      if (failures-- > 0) throw new ArgoError('CONFLICT', 'changed by somebody');
      stored = object;
      return object;
    };
    const source = {
      namespace: 'argocd',
      get: async () => {
        if (!stored) throw new ArgoError('NOT_FOUND', 'not found');
        return stored;
      },
      create: write,
      update: write,
    } as unknown as ObjectSource;
    return { source, data: () => stored?.data as Record<string, string> };
  }

  it('creates the mapping and gives every controller its shard', async () => {
    const { source, data } = fakeSource(0);
    const claim = { replicas: 2, timeoutMs: 30_000 };
    assert.equal(await claimShard(source, { ...claim, hostname: 'a' }), 0);
    assert.equal(await claimShard(source, { ...claim, hostname: 'b' }), 1);
    assert.equal(await claimShard(source, { ...claim, hostname: 'a' }), 0);
    assert.equal(await claimShard(source, { ...claim, hostname: 'c' }), undefined);
    const names = (JSON.parse(data().shardControllerMapping!) as { ControllerName: string }[]).map(
      ({ ControllerName }) => ControllerName,
    );
    assert.deepEqual(names, ['a', 'b']);
  });

  it('tries again when somebody else was faster', async () => {
    const claim = { replicas: 1, hostname: 'a', timeoutMs: 30_000 };
    assert.equal(await claimShard(fakeSource(3).source, claim), 0);
    await assert.rejects(claimShard(fakeSource(9).source, claim), { code: 'CONFLICT' });
  });
});
