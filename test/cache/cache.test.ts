/** What all caches have in common: `TestCacheClient` and the tests of the key names in `util/cache`. */
import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  type Cache,
  MemoryCache,
  RedisCache,
  RedisClient,
  TwoLevelCache,
  versionedCache,
} from '../../src/cache/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { needsRedis, startRedis, until } from './support.ts';

const MINUTE = 60_000;

async function openAll(t: TestContext): Promise<[string, Cache][]> {
  const { address } = await startRedis(t);
  const client = new RedisClient({ address });
  t.after(() => client.close());
  const redis = new RedisCache(client, { compression: 'none' });
  return [
    ['memory', new MemoryCache()],
    ['redis', redis],
    ['two levels', new TwoLevelCache(redis)],
  ];
}

test('all caches do the same', needsRedis, async (t) => {
  for (const [name, cache] of await openAll(t)) {
    const items = versionedCache(cache);
    await items.setIfAbsent('foo', '"bar"', MINUTE);
    equal(await items.get('foo'), '"bar"', name);
    await items.setIfAbsent('foo', '"other"', MINUTE);
    equal(await items.get('foo'), '"bar"', name);
    equal(await cache.get('foo|1.8.3'), '"bar"', name);
    equal(await cache.get('foo'), undefined, name);
    equal(await items.rename('foo', 'moved', MINUTE), true, name);
    equal(await items.rename('foo', 'moved', MINUTE), false, name);
    deepEqual([await items.get('foo'), await items.get('moved')], [undefined, '"bar"'], name);
    await items.set('moved', '1', MINUTE);
    equal(await items.get('moved'), '1', name);
    await items.delete('moved');
    await items.delete('moved');
    equal(await items.get('moved'), undefined, name);
    // The original would keep this for an hour; and a lifetime that is over deletes the value.
    await items.set('short', '1', 30);
    await until(async () => (await items.get('short')) === undefined);
    await items.set('over', '1', MINUTE);
    await items.set('over', '2', 0);
    equal(await items.get('over'), undefined, name);
    await items.setIfAbsent('over', '2', -1);
    equal(await items.get('over'), undefined, name);
  }
});

test('the memory cache behaves like a simple model', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const random = new Random(SEED);
  const maxSize = 200;
  const cache = new MemoryCache(maxSize);
  /** The most recently used value comes last. */
  let model: { key: string; value: string; end: number }[] = [];
  const take = (key: string) => {
    const found = model.find((entry) => entry.key === key && entry.end > Date.now());
    model = model.filter((entry) => entry.key !== key && entry.end > Date.now());
    return found;
  };
  const store = (key: string, value: string, end: number): void => {
    take(key);
    if (end > Date.now()) model.push({ key, value, end });
  };
  for (let step = 0; step < 20_000; step++) {
    const key = `k${random.int(12)}`;
    const other = `k${random.int(12)}`;
    const ttl = random.pick([0, 10, 1_000, 5 * MINUTE]);
    const action = random.int(6);
    if (action < 2) {
      // Short enough that nothing has to go: expired values may take up room for a while.
      const value = 'x'.repeat(1 + random.int(8));
      void cache.set(key, value, ttl);
      store(key, value, Date.now() + ttl);
    } else if (action === 2) {
      void cache.delete(key);
      take(key);
    } else if (action === 3) {
      void cache.rename(key, other, ttl);
      const found = take(key);
      if (found) store(other, found.value, Math.min(found.end, Date.now() + ttl));
    } else if (action === 4) {
      const found = take(key);
      equal(cache.peek(key)?.value, found?.value);
      if (found) model.push(found);
    } else t.mock.timers.tick(random.pick([1, 500, MINUTE]));
  }
  // When room is needed, the values that were used least recently go first.
  void cache.set('big', 'y'.repeat(maxSize - 30), MINUTE);
  equal(cache.peek('big')?.value.length, maxSize - 30);
  const live = model.filter(({ end }) => end > Date.now());
  const kept = live.map(({ key }) => cache.peek(key) !== undefined);
  ok(!kept.includes(false) || !kept.slice(0, kept.indexOf(false)).includes(true));
  void cache.set('huge', 'z'.repeat(maxSize + 1), MINUTE);
  equal(cache.peek('huge'), undefined);
  cache.clear();
  equal(cache.peek('big'), undefined);
  throws(() => new MemoryCache(0), { code: 'INVALID_ARGUMENT' });
});
