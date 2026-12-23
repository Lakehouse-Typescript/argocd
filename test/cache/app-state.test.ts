/** State of applications: the cases of `util/cache/appstate` and `server/cache`, changes, and the users of the cache. */
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import type { ApplicationTree } from '../../src/api/types.ts';
import { sleep } from '../../src/async.ts';
import { EncryptedCache } from '../../src/auth/encrypted-cache.ts';
import { SharedTokenStorage } from '../../src/auth/token-storage.ts';
import {
  type Cache,
  cacheOptionsFromEnv,
  MemoryCache,
  MemoryPubSub,
  type OpenCache,
  openCache,
  RedisCache,
  RedisClient,
  StoredAppState,
  TwoLevelCache,
} from '../../src/cache/index.ts';
import { ArgoError } from '../../src/errors.ts';
import { needsRedis, startRedis, until } from './support.ts';

const HOUR = 60 * 60_000;

/** Counts what is written and allows a look at the entries. */
class Store extends MemoryCache {
  readonly written: string[] = [];

  override async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.written.push(key);
    await super.set(key, value, ttlMs);
  }
}

const inMemory = (cache: Cache = new MemoryCache(), treeShardSize = 0): StoredAppState =>
  new StoredAppState({ cache, pubSub: new MemoryPubSub(), treeShardSize });

test('managed resources', async () => {
  const state = inMemory();
  equal(await state.getManagedResources('my-appname'), undefined);
  await state.setManagedResources('my-appname', [{ name: 'my-name' }]);
  equal(await state.getManagedResources('other-appname'), undefined);
  deepEqual(await state.getManagedResources('my-appname'), [{ name: 'my-name' }]);
  await state.setManagedResources('my-appname', []);
  deepEqual(await state.getManagedResources('my-appname'), []);
  await state.setManagedResources('my-appname', undefined);
  equal(await state.getManagedResources('my-appname'), undefined);
});

test('resource trees', async () => {
  const state = inMemory();
  equal(await state.getResourcesTree('my-appname'), undefined);
  await state.setResourcesTree('my-appname', { nodes: [{}] });
  equal(await state.getResourcesTree('other-appname'), undefined);
  deepEqual(await state.getResourcesTree('my-appname'), { nodes: [{}] });
  await state.setResourcesTree('my-appname', {});
  deepEqual(await state.getResourcesTree('my-appname'), {});
  await state.setResourcesTree('my-appname', undefined);
  equal(await state.getResourcesTree('my-appname'), undefined);
});

test('information about clusters', async () => {
  const state = inMemory();
  equal(await state.getClusterInfo('http://minikube'), undefined);
  const info = { serverVersion: '0.24.0', connectionState: { status: '', message: '', attemptedAt: null } };
  await state.setClusterInfo('http://kind-cluster', { ...info, applicationsCount: 0 });
  equal(await state.getClusterInfo('http://kind-clusterss'), undefined);
  deepEqual(await state.getClusterInfo('http://kind-cluster'), { ...info, applicationsCount: 0 });
  await state.setClusterInfo('http://kind-cluster', undefined);
  equal(await state.getClusterInfo('http://kind-cluster'), undefined);
});

test('connections to repositories', async () => {
  const state = inMemory();
  const result = (status: string) => ({ status, message: '', attemptedAt: null });
  equal(await state.getRepoConnectionState('my-repo', ''), undefined);
  await state.setRepoConnectionState('my-repo', '', result('my-state'));
  equal(await state.getRepoConnectionState('my-repo', 'some-project'), undefined);
  await state.setRepoConnectionState('my-repo', 'some-project', result('my-project-state'));
  deepEqual(await state.getRepoConnectionState('my-repo', ''), result('my-state'));
  deepEqual(await state.getRepoConnectionState('my-repo', 'some-project'), result('my-project-state'));
  await state.setRepoConnectionState('my-repo', '', undefined);
  equal(await state.getRepoConnectionState('my-repo', ''), undefined);
});

test('two controllers that take turns with an application', async () => {
  const external = new MemoryCache();
  for (const size of [0, 1]) {
    const first = inMemory(new TwoLevelCache(external), size);
    const second = inMemory(new TwoLevelCache(external), size);
    const reader = inMemory(external, size);
    const healthy = {
      nodes: [
        { kind: 'Pod', name: 'pod-1' },
        { kind: 'Pod', name: 'pod-2' },
      ],
    };
    const suspended = {
      nodes: [
        { kind: 'Deployment', name: 'deploy' },
        { kind: 'Deployment', name: 'other' },
      ],
    };
    await second.setResourcesTree('my-app', healthy);
    await second.setManagedResources('my-app', [{ name: 'one' }]);
    await first.setResourcesTree('my-app', suspended);
    await first.setManagedResources('my-app', [{ name: 'two' }]);
    second.invalidate('my-app');
    await second.setResourcesTree('my-app', healthy);
    await second.setManagedResources('my-app', [{ name: 'one' }]);
    deepEqual((await reader.getResourcesTree('my-app'))?.nodes, healthy.nodes);
    deepEqual(await reader.getManagedResources('my-app'), [{ name: 'one' }]);
  }
  inMemory(external).invalidate('my-app');
});

test('a small change of a large tree writes one part', async () => {
  const store = new Store();
  const state = inMemory(new TwoLevelCache(store), 10);
  const nodes = Array.from({ length: 95 }, (_, index) => ({ kind: 'Pod', name: `pod-${index}`, uid: 'a' }));
  const tree: ApplicationTree = { nodes, hosts: [{ name: 'node-1' }] };
  await state.setResourcesTree('guestbook', tree);
  // The marker comes first; the part that tells the number of parts comes last.
  equal(store.written.length, 11);
  equal(store.written.at(-1), 'app|resources-tree|guestbook|1.8.3');
  store.written.length = 0;
  const changed = nodes.map((node) => (node.name === 'pod-94' ? { ...node, uid: 'b' } : node));
  await state.setResourcesTree('guestbook', { ...tree, nodes: changed });
  equal(store.written.length, 1);
  const read = await state.getResourcesTree('guestbook');
  equal(read?.nodes?.find(({ name }) => name === 'pod-94')?.uid, 'b');
  deepEqual([read?.nodes?.length, read?.hosts], [95, [{ name: 'node-1' }]]);
  // A tree with a missing part is no tree.
  await store.delete('app|resources-tree|guestbook|3|1.8.3');
  equal(await inMemory(store).getResourcesTree('guestbook'), undefined);
});

test('damaged entries are errors', async () => {
  const store = new MemoryCache();
  const state = inMemory(store);
  const error = { code: 'INTERNAL', message: /^failed to decode cached data/ };
  for (const text of ['{', '[]', '"text"', '5']) {
    await store.set('app|resources-tree|a|1.8.3', text, HOUR);
    await rejects(state.getResourcesTree('a'), error, text);
  }
  await store.set('app|managed-resources|a|1.8.3', '{}', HOUR);
  await rejects(state.getManagedResources('a'), error);
  await store.set('app|resources-tree|a|1.8.3', '{"shardsCount":1000000000}', HOUR);
  await rejects(state.getResourcesTree('a'), { code: 'INTERNAL' });
  // Go writes and reads these.
  await store.set('app|managed-resources|a|1.8.3', 'null', HOUR);
  deepEqual(await state.getManagedResources('a'), []);
  await store.set('app|resources-tree|a|1.8.3', '{"nodes":null,"shardsCount":1}', HOUR);
  equal((await state.getResourcesTree('a'))?.shardsCount, 1);
});

/** The two ways to keep the state. */
async function openBoth(t: TestContext): Promise<OpenCache[]> {
  const { address } = await startRedis(t);
  const options = cacheOptionsFromEnv({ REDIS_SERVER: address });
  const caches = [await openCache({ ...options, redis: undefined }), await openCache(options)];
  t.after(async () => {
    for (const cache of caches) await cache.close();
  });
  return caches;
}

test('changes are announced, with Redis and without', needsRedis, async (t) => {
  for (const { appState, pubSub } of await openBoth(t)) {
    const stop = new AbortController();
    const seen: string[] = [];
    let isWorking = false;
    const following = appState.onManagedResourcesChanged(
      'guestbook',
      async () => {
        ok(!isWorking, 'one call at a time');
        isWorking = true;
        const text = JSON.stringify(await appState.getResourcesTree('guestbook'));
        await sleep(20);
        seen.push(text);
        isWorking = false;
      },
      stop.signal,
    );
    await sleep(100);
    deepEqual(seen, []);
    await appState.setResourcesTree('other', {});
    await appState.setResourcesTree('guestbook', { nodes: [{ name: 'a' }] });
    await until(() => seen.length === 1);
    deepEqual(seen, ['{"nodes":[{"name":"a"}]}']);
    // Changes that come while the callback works are seen together.
    for (let i = 0; i < 20; i++)
      await appState.setResourcesTree('guestbook', { nodes: [{ name: String(i) }] });
    await until(() => seen.at(-1) === '{"nodes":[{"name":"19"}]}');
    ok(seen.length < 20);
    stop.abort();
    await following;

    const failing = appState.onManagedResourcesChanged(
      'guestbook',
      () => Promise.reject(new ArgoError('INTERNAL', 'the client is gone')),
      new AbortController().signal,
    );
    const failed = rejects(failing, /the client is gone/);
    await sleep(50);
    await pubSub.publish('app|managed-resources|guestbook|1.8.3', '');
    await failed;
    await appState.onManagedResourcesChanged('guestbook', async () => {}, AbortSignal.abort());
  }
});

test('a change at the moment when the callback ends is not missed', async () => {
  for (let steps = 0; steps < 12; steps++) {
    const pubSub = new MemoryPubSub();
    const state = new StoredAppState({ cache: new MemoryCache(), pubSub });
    const stop = new AbortController();
    let calls = 0;
    const callback = (): Promise<void> => {
      if (++calls > 1) return Promise.resolve();
      const work = Promise.resolve();
      let later: Promise<unknown> = work;
      for (let step = 0; step < steps; step++) later = later.then(() => {});
      later.then(() => pubSub.publish('app|managed-resources|a|1.8.3', ''));
      return work;
    };
    const following = state.onManagedResourcesChanged('a', callback, stop.signal);
    await pubSub.publish('app|managed-resources|a|1.8.3', '');
    await sleep(1);
    equal(calls, 2, `after ${steps} steps`);
    stop.abort();
    await following;
  }
});

test('changes during a lost connection are not missed', needsRedis, async (t) => {
  const server = await startRedis(t);
  const cache = await openCache(cacheOptionsFromEnv({ REDIS_SERVER: server.address }));
  t.after(() => cache.close());
  let calls = 0;
  const stop = new AbortController();
  const following = cache.appState.onManagedResourcesChanged('a', async () => void calls++, stop.signal);
  await cache.appState.setResourcesTree('a', {});
  await sleep(100);
  await server.stop();
  calls = 0;
  await server.start();
  await until(() => calls === 1);
  stop.abort();
  await following;
});

test('revoked tokens are shared', needsRedis, async (t) => {
  const server = await startRedis(t);
  const first = new RedisClient({ address: server.address });
  const second = new RedisClient({ address: server.address });
  const one = new SharedTokenStorage(first);
  const two = new SharedTokenStorage(second);
  t.after(() => Promise.all([one.close(), two.close(), first.close(), second.close()]));
  await one.revoke('before', HOUR);
  await two.start();
  ok(two.isRevoked('before'));
  await until(async () => {
    await one.revoke('after', HOUR);
    return two.isRevoked('after');
  });
  equal(String(await first.get('revoked-token|after')), '');
});

test('the state of single sign-on', needsRedis, async (t) => {
  for (const { client } of await openBoth(t)) {
    const cache = new EncryptedCache(client, randomBytes(32));
    await cache.set('userinfo_response_x', '{"sub":"x"}', HOUR);
    equal(await cache.get('userinfo_response_x'), '{"sub":"x"}');
    ok(!(await client.get('userinfo_response_x'))?.includes('sub'));
  }
});

test('values of any size and content', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const client = new RedisClient({ address });
  t.after(() => client.close());
  for (const compression of ['none', 'gzip'] as const) {
    const cache = new RedisCache(client, { compression, keyPrefix: 'argocd-dev:' });
    for (const size of [0, 1, 30_000, 33_000, 3_000_000]) {
      const value = JSON.stringify(`grün 🚢 \u2028 <&> ${'x1'.repeat(size / 2)}`);
      await cache.set('key', value, HOUR);
      equal(await cache.get('key'), value);
    }
    await cache.setIfAbsent('key', '1', HOUR);
    ok((await cache.get('key')) !== '1');
    equal(await cache.rename('key', 'other'), true);
    equal(await cache.rename('key', 'other'), false);
    await cache.delete('other');
    equal(await cache.get('other'), undefined);
  }
  deepEqual(await client.keys(''), []);
  const cache = new RedisCache(client);
  await client.set('key.gz', 'no gzip', HOUR);
  await rejects(cache.get('key'), {
    code: 'INTERNAL',
    message: /^failed to decode cached data: incorrect header/,
  });
});
