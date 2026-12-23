import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';
import { ResourceStore, type StoredObject, type StoreEvent } from '../../src/application/store.ts';

const object = (name: string, resourceVersion: string, uid = `uid-${name}`): StoredObject => ({
  metadata: { namespace: 'argocd', name, uid, resourceVersion },
});

/** A store with what it told its listeners, as `name before -> after`. */
function observedStore(...objects: StoredObject[]): { store: ResourceStore<StoredObject>; seen: string[] } {
  const store = new ResourceStore<StoredObject>();
  store.apply({ type: 'SYNC', objects });
  const seen: string[] = [];
  store.onChange(({ before, after }) => {
    const { name } = (after ?? before)!.metadata;
    seen.push(
      `${name} ${before?.metadata.resourceVersion ?? '-'} -> ${after?.metadata.resourceVersion ?? '-'}`,
    );
  });
  return { store, seen };
}

const versionOf = (store: ResourceStore<StoredObject>, name: string): string | undefined =>
  store.get(`argocd/${name}`)?.metadata.resourceVersion;

describe('ResourceStore', () => {
  test('follows events', () => {
    const { store, seen } = observedStore(object('a', '1'), object('b', '1'));
    store.apply({ type: 'MODIFIED', object: object('a', '2') });
    store.apply({ type: 'ADDED', object: object('c', '3') });
    store.apply({ type: 'DELETED', object: object('b', '1') });
    store.apply({ type: 'SYNC', objects: [object('a', '4')] });
    assert.deepEqual(seen, ['a 1 -> 2', 'c - -> 3', 'b 1 -> -', 'c 3 -> -', 'a 2 -> 4']);
    assert.deepEqual([...store.values()], [object('a', '4')]);
    assert.equal(store.size, 1);
  });

  test('keeps its own newer versions until the server reports them', () => {
    const { store, seen } = observedStore(object('a', '9'));
    store.writeBack(object('a', '11'));
    assert.equal(versionOf(store, 'a'), '11');
    store.apply({ type: 'MODIFIED', object: object('a', '10') });
    assert.equal(versionOf(store, 'a'), '11', 'an older version arrives late');
    store.writeBack(object('a', '10'));
    assert.equal(versionOf(store, 'a'), '11', 'an older version is written late');
    store.apply({ type: 'MODIFIED', object: object('a', '12') });
    assert.equal(versionOf(store, 'a'), '12');
    assert.deepEqual(seen, ['a 9 -> 11', 'a 10 -> 12'], 'listeners compare with what the server said before');
  });

  test('does not bring back what is gone', () => {
    const { store, seen } = observedStore(object('a', '1'));
    assert.equal(store.evict(object('a', '1', 'another')), false);
    assert.equal(store.evict(object('a', '1')), true);
    store.writeBack(object('a', '2'));
    store.apply({ type: 'MODIFIED', object: object('a', '2') });
    assert.equal(store.size, 0);
    store.apply({ type: 'ADDED', object: object('a', '5', 'new') });
    assert.equal(versionOf(store, 'a'), '5', 'a new object with the same name');
    store.apply({ type: 'DELETED', object: object('a', '3') });
    assert.equal(versionOf(store, 'a'), '5', 'the end of the old object arrives late');
    assert.deepEqual(seen, ['a - -> 5']);
  });

  test('a listener that fails does not stop the others', () => {
    const { store, seen } = observedStore();
    const failing = store.onChange(() => {
      throw new Error('broken');
    });
    store.apply({ type: 'ADDED', object: object('a', '1') });
    failing();
    const late: unknown[] = [];
    store.onChange((change) => late.push(change));
    store.apply({ type: 'ADDED', object: object('b', '1') });
    assert.deepEqual([seen.length, late.length], [2, 1]);
  });

  test('starts to follow again, after longer and longer pauses, until it is stopped', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const { store } = observedStore();
      const controller = new AbortController();
      let [connections, ready] = [0, 0];
      const work = store.follow(
        async function* (signal): AsyncGenerator<StoreEvent<StoredObject>> {
          connections++;
          assert.equal(signal, controller.signal);
          if (connections <= 2) throw new Error('connection refused');
          yield { type: 'SYNC', objects: [object('a', String(connections))] };
          if (connections === 3) throw new Error('connection lost');
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
        },
        controller.signal,
        () => ready++,
      );
      const passes = async (milliseconds: number): Promise<number> => {
        for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
        mock.timers.tick(milliseconds);
        for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
        return connections;
      };
      assert.deepEqual([await passes(999), await passes(1)], [1, 2]);
      assert.deepEqual([await passes(1999), await passes(1)], [2, 3]);
      assert.deepEqual([ready, versionOf(store, 'a')], [1, '3']);
      assert.deepEqual([await passes(999), await passes(1)], [3, 4], 'short again after a success');
      assert.deepEqual([ready, versionOf(store, 'a')], [2, '4']);
      controller.abort();
      await work;
    } finally {
      mock.timers.reset();
    }
  });
});
