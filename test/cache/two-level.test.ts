/** The cases of `util/cache/twolevelclient_test.go` and what is particular to our implementation. */
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type Cache, MemoryCache, TwoLevelCache } from '../../src/cache/index.ts';
import { ArgoError } from '../../src/errors.ts';
import { createLogger } from '../../src/log.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Stands in for Redis: counts the writes and can fail. */
class Store extends MemoryCache {
  writes = 0;
  isReadable = true;
  isWritable = true;
  /** Runs before a value is returned, to let something else happen in between. */
  beforeAnswer = async (): Promise<void> => {};

  override async get(key: string): Promise<string | undefined> {
    if (!this.isReadable) throw new ArgoError('UNAVAILABLE', 'connection refused');
    const value = await super.get(key);
    await this.beforeAnswer();
    return value;
  }

  override async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.writes++;
    if (!this.isWritable) throw new ArgoError('UNAVAILABLE', 'write failed');
    await super.set(key, value, ttlMs);
  }

  /** The writes since the last call. */
  takeWrites(): number {
    const { writes } = this;
    this.writes = 0;
    return writes;
  }
}

function setUp(
  t: TestContext,
  checkIntervalMs = 0,
): { store: Store; cache: TwoLevelCache; lines: string[]; pass: (milliseconds: number) => void } {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const store = new Store();
  const lines: string[] = [];
  const logger = createLogger({ write: (line) => lines.push(line) });
  const cache = new TwoLevelCache(store, { checkIntervalMs, logger });
  return { store, cache, lines, pass: (milliseconds) => t.mock.timers.tick(milliseconds) };
}

test('an unchanged value is not written again, a changed one is', async (t) => {
  const { store, cache } = setUp(t);
  for (let i = 0; i < 3; i++) await cache.set('key', '"value"', HOUR);
  // The marker and the key.
  equal(store.takeWrites(), 2);
  await cache.set('key', '"changed"', HOUR);
  equal(store.takeWrites(), 1);
  equal(await store.get('key'), '"changed"');
});

test('all values are written again after the store has lost its data', async (t) => {
  const { store, cache, lines } = setUp(t);
  const keys = ['app|managed-resources|a', 'app|managed-resources|b', 'app|resources-tree|a'];
  for (const key of keys) await cache.set(key, '1', HOUR);
  await cache.set(keys[0] ?? '', '1', HOUR);
  deepEqual(lines, []);
  store.clear();
  for (const key of keys) await cache.set(key, '1', HOUR);
  for (const key of keys) equal(await store.get(key), '1');
  equal(lines.length, 1);
  match(
    lines[0] ?? '',
    /level=info msg="Marker key 'twolevelclient\|marker\|[-0-9a-f]{36}' is missing from external/,
  );
});

test('the store is not asked too often whether it has lost its data', async (t) => {
  const { store, cache, pass } = setUp(t, HOUR / 2);
  await cache.set('key', '1', 24 * HOUR);
  await cache.set('key', '1', 24 * HOUR);
  store.clear();
  await cache.set('key', '1', 24 * HOUR);
  equal(await store.get('key'), undefined);
  pass(HOUR);
  await cache.set('key', '1', 24 * HOUR);
  equal(await store.get('key'), '1');
});

test('a store that does not answer has not lost its data', async (t) => {
  const { store, cache, lines } = setUp(t);
  await cache.set('key', '1', HOUR);
  store.isReadable = false;
  await cache.set('key', '1', HOUR);
  equal(store.takeWrites(), 2);
  equal(await cache.get('key'), '1');
  match(
    lines.join(),
    /level=warning msg="Failed to check marker key '.*' in external cache: connection refused"/,
  );
});

test('a marker that has expired is not taken for lost data', async (t) => {
  const { cache, lines, pass, store } = setUp(t);
  await cache.set('key', '1', 72 * HOUR);
  pass(24 * HOUR + MINUTE);
  await cache.set('key', '1', 72 * HOUR);
  deepEqual(lines, []);
  store.clear();
  await cache.set('key', '1', 72 * HOUR);
  equal(lines.length, 1);
});

test('a marker that could not be written is written later', async (t) => {
  const { store, cache, lines } = setUp(t);
  store.isWritable = false;
  await rejects(cache.set('key', '1', HOUR), /write failed/);
  match(
    lines.splice(0).join(),
    /level=warning msg="Failed to save marker key '.*' in external cache: write failed"/,
  );
  store.isWritable = true;
  // The value was not written either, so it counts as changed.
  await cache.set('key', '1', HOUR);
  equal(await store.get('key'), '1');
  await cache.set('key', '1', HOUR);
  deepEqual(lines, []);
  store.takeWrites();
  await cache.set('key', '1', HOUR);
  equal(store.takeWrites(), 0);
});

test('another process may have changed the value', async (t) => {
  const { store, cache } = setUp(t);
  const other = new TwoLevelCache(store);
  await cache.set('key', '"healthy"', HOUR);
  await other.set('key', '"suspended"', HOUR);
  cache.invalidateLocal('key');
  await cache.set('key', '"healthy"', HOUR);
  equal(await store.get('key'), '"healthy"');
});

test('an unchanged value is written again when half of its lifetime is over', async (t) => {
  const { store, cache, pass } = setUp(t);
  await cache.set('key', '1', HOUR);
  store.takeWrites();
  pass(29 * MINUTE);
  await cache.set('key', '1', HOUR);
  equal(store.takeWrites(), 0);
  pass(2 * MINUTE);
  await cache.set('key', '1', HOUR);
  equal(store.takeWrites(), 1);
  pass(40 * MINUTE);
  equal(cache.getLocal('key'), '1');
  equal(await store.get('key'), '1');
  await cache.set('key', '1', 2 * HOUR);
  equal(store.takeWrites(), 1);
});

test('nobody knows how long the store will have a value that was only read', async (t) => {
  const { store, cache, pass } = setUp(t);
  await cache.set('other', '1', HOUR);
  await store.set('key', '1', 15 * MINUTE);
  store.takeWrites();
  equal(await cache.get('key'), '1');
  await cache.set('key', '1', 15 * MINUTE);
  await cache.set('key', '1', 15 * MINUTE);
  equal(store.takeWrites(), 1);

  await store.set('read', '1', HOUR);
  equal(await cache.get('read'), '1');
  await store.set('read', '2', HOUR);
  equal(await cache.get('read'), '1');
  pass(11 * MINUTE);
  equal(await cache.get('read'), '2');
});

test('a value that is read while it changes is not kept', async (t) => {
  const { store, cache } = setUp(t);
  await store.set('key', '"old"', HOUR);
  store.beforeAnswer = async () => {
    store.beforeAnswer = async () => {};
    await cache.set('key', '"new"', HOUR);
  };
  equal(await cache.get('key'), '"old"');
  equal(await cache.get('key'), '"new"');
});

test('deleting, renaming and locks go to the store', async (t) => {
  const { store, cache } = setUp(t);
  await cache.set('key', '1', HOUR);
  equal(await cache.rename('key', 'moved', HOUR), true);
  equal(await cache.rename('key', 'moved', HOUR), false);
  deepEqual([await cache.get('key'), await cache.get('moved')], [undefined, '1']);
  await cache.setIfAbsent('moved', '2', HOUR);
  equal(await cache.get('moved'), '1');
  await cache.setIfAbsent('lock', '"one"', HOUR);
  await cache.setIfAbsent('lock', '"two"', HOUR);
  equal(await cache.get('lock'), '"one"');
  await cache.delete('moved');
  deepEqual([await cache.get('moved'), await store.get('moved')], [undefined, undefined]);
  // Deleted and stored again: the same value must reach the store.
  await cache.set('moved', '1', HOUR);
  equal(await store.get('moved'), '1');
});

test('many writers ask only once whether the data is lost', async (t) => {
  const { store, cache } = setUp(t, HOUR);
  const names = Array.from({ length: 100 }, (_, index) => `key-${index}`);
  await Promise.all(names.map((name) => cache.set(name, '1', 24 * HOUR)));
  equal(store.takeWrites(), 101);
  let reads = 0;
  store.beforeAnswer = async () => {
    reads++;
  };
  await Promise.all(names.map((name) => cache.set(name, '1', 24 * HOUR)));
  equal(store.takeWrites(), 0);
  ok(reads <= 1);
});

test('any cache can be the store', async () => {
  const store: Cache = new TwoLevelCache(new MemoryCache());
  const cache = new TwoLevelCache(store);
  await cache.set('key', '1', HOUR);
  equal(await cache.get('key'), '1');
});
