/** Changes on their way to clients: everybody gets them, and slow clients do not fill the memory. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Application } from '../../../src/api/types.ts';
import type { StoreChange } from '../../../src/application/store.ts';
import { type Logger, silentLogger } from '../../../src/log.ts';
import { Broadcaster, type ChangeEvent, versionOf } from '../../../src/server/application/broadcaster.ts';

const application = (name: string, resourceVersion: string): Application => ({
  metadata: { name, namespace: 'argocd', resourceVersion },
  spec: { destination: {}, project: 'default' },
});

/** A store that changes when the test says so. */
function world(bufferSize?: number) {
  let publish: (change: StoreChange<Application>) => void = () => undefined;
  const known = new Map<string, Application>();
  const store = {
    get: (key: string) => known.get(key),
    *values() {
      yield* known.values();
    },
    writeBack: () => undefined,
    onChange: (listener: (change: StoreChange<Application>) => void) => {
      publish = listener;
      return () => {
        publish = () => undefined;
      };
    },
  };
  const warnings: string[] = [];
  const logger: Logger = {
    ...silentLogger,
    warn: (message) => void warnings.push(message),
    with: () => logger,
  };
  const changes = new Broadcaster<Application>(store, { bufferSize, logger });
  const put = (name: string, resourceVersion: string): Application => {
    const after = application(name, resourceVersion);
    const key = `argocd/${name}`;
    const before = known.get(key);
    known.set(key, after);
    publish({ before, after });
    return after;
  };
  const remove = (name: string): void => {
    const before = known.get(`argocd/${name}`);
    known.delete(`argocd/${name}`);
    publish({ before, after: undefined });
  };
  return { changes, put, remove, warnings };
}

const named = ({ type, object }: ChangeEvent<Application>): string => `${type} ${object.metadata.name}`;

test('all clients get the changes that they want', async () => {
  const { changes, put, remove } = world();
  const stop = new AbortController();
  const all = changes.subscribe();
  const some = changes.subscribe(({ object }) => object.metadata.name === 'b');
  put('a', '1');
  put('b', '2');
  put('a', '3');
  remove('a');
  const received: string[] = [];
  for await (const event of all.events(stop.signal)) if (received.push(named(event)) === 4) break;
  assert.deepEqual(received, ['ADDED a', 'ADDED b', 'MODIFIED a', 'DELETED a']);
  const first = await some.events(stop.signal).next();
  assert.ok(!first.done);
  assert.equal(named(first.value), 'ADDED b');
  assert.equal(changes.resourceVersion, '3');
});

test('a client that waits stops at once', { timeout: 2000 }, async () => {
  const { changes, put } = world();
  const stop = new AbortController();
  const events = changes.subscribe().events(stop.signal);
  const next = events.next();
  stop.abort();
  assert.equal((await next).done, true);
  put('a', '1');
  assert.equal((await events.next()).done, true);
});

test('a slow client loses changes, and the others do not', async () => {
  const { changes, put, warnings } = world(3);
  const slow = changes.subscribe();
  const closed = changes.subscribe();
  closed.close();
  for (let version = 1; version <= 10; version++) put('a', String(version));
  assert.equal(warnings.length, 7);
  const received: (string | undefined)[] = [];
  for await (const { object } of slow.events(new AbortController().signal))
    if (received.push(object.metadata.resourceVersion) === 3) break;
  assert.deepEqual(received, ['1', '2', '3']);
});

test('a change of our own is waited for', { timeout: 5000 }, async () => {
  const { changes, put, warnings } = world();
  const written = application('a', '7');
  const waiting = changes.untilKnown(written, new AbortController().signal);
  put('a', '6');
  put('b', '9');
  put('a', '8');
  await waiting;
  assert.deepEqual(warnings, []);
  await Promise.all([changes.untilKnown(application('a', '99'), AbortSignal.timeout(20)), sleep(30)]);
  assert.deepEqual(warnings, ['waitSync failed: timed out']);
});

test('versions are numbers', () => {
  assert.deepEqual(['12', '', undefined, 'x', '1x', '-1'].map(versionOf), [12, 0, 0, 0, 0, 0]);
});
