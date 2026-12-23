/** Port of the original's reposerver/repository/lock_test.go, with tests for the other locks. */
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { KeyedMutex, Semaphore } from '../../src/locks.ts';
import { type Release, RepositoryLock } from '../../src/repo/repository-lock.ts';

const PENDING = 'pending';

/** The result of a promise, or `pending` when it takes longer than a moment. */
const quickly = <T>(work: Promise<T>): Promise<T | typeof PENDING> =>
  Promise.race([work, sleep(20).then(() => PENDING as typeof PENDING)]);

/** A lock for one repository that notes how it was prepared. */
class Fixture {
  readonly prepared: string[] = [];
  readonly #lock = new RepositoryLock();

  acquire(revision: string, allowConcurrent = true, signal?: AbortSignal): Promise<Release> {
    const prepare = async (clean: boolean): Promise<Release> => {
      this.prepared.push(clean ? `${revision} clean` : revision);
      if (revision === 'broken') throw new Error('failed');
      return async () => void this.prepared.push('close');
    };
    return this.#lock.acquire('repository', revision, allowConcurrent, prepare, signal);
  }

  /** Acquires a lock that must be free. */
  async now(revision: string, allowConcurrent = true): Promise<Release> {
    const release = await quickly(this.acquire(revision, allowConcurrent));
    if (release === PENDING) throw new Error(`revision ${revision} is locked`);
    return release;
  }
}

test('operations with the same revision share a repository', async () => {
  const fixture = new Fixture();
  const [first, second] = [await fixture.now('1'), await fixture.now('1')];
  await first();
  await first();
  deepEqual(fixture.prepared, ['1 clean']);
  await second();
  deepEqual(fixture.prepared, ['1 clean', 'close']);
});

test('operations with different revisions wait for each other', async () => {
  const fixture = new Fixture();
  const first = await fixture.now('1');
  const waiting = fixture.acquire('2');
  equal(await quickly(waiting), PENDING);
  await first();
  await (await waiting)();
  deepEqual(fixture.prepared, ['1 clean', 'close', '2 clean', 'close']);
});

test('an operation that changes files is alone', async () => {
  for (const [one, two] of [
    [false, false],
    [false, true],
    [true, false],
  ]) {
    const fixture = new Fixture();
    const first = await fixture.now('1', one);
    const waiting = fixture.acquire('1', two);
    equal(await quickly(waiting), PENDING);
    await first();
    await (await waiting)();
  }
});

test('the repository is cleaned when files of others may be left', async () => {
  const fixture = new Fixture();
  const use = async (revision: string, allowConcurrent = true): Promise<void> => {
    await (await fixture.now(revision, allowConcurrent))();
  };
  await use('1');
  await use('1');
  await use('2');
  await use('2', false);
  await use('2');
  await rejects(fixture.acquire('broken'), /^ArgoError: failed to initialize repository resources: failed$/);
  await use('2');
  const prepared = fixture.prepared.filter((entry) => entry !== 'close');
  deepEqual(prepared, ['1 clean', '1', '2 clean', '2', '2 clean', 'broken clean', '2 clean']);
});

test('waiting ends when the operation is aborted', async () => {
  const fixture = new Fixture();
  const first = await fixture.now('1');
  const controller = new AbortController();
  const waiting = fixture.acquire('2', true, controller.signal);
  controller.abort();
  await rejects(waiting, { code: 'ABORTED' });
  await first();
  await (await fixture.now('2'))();
});

test('many operations with few revisions all finish', async () => {
  const fixture = new Fixture();
  const inUse = new Map<string, number>();
  const work = async (index: number): Promise<void> => {
    const revision = String(index % 3);
    const release = await fixture.acquire(revision, index % 5 !== 0);
    inUse.set(revision, (inUse.get(revision) ?? 0) + 1);
    equal([...inUse.values()].filter((count) => count > 0).length, 1);
    await sleep(index % 4);
    inUse.set(revision, (inUse.get(revision) ?? 0) - 1);
    await release();
  };
  await Promise.all(Array.from({ length: 60 }, (_, index) => work(index)));
});

test('work for the same key runs one after the other', async () => {
  const mutex = new KeyedMutex();
  const events: string[] = [];
  const work = (name: string) => async (): Promise<void> => {
    events.push(`start ${name}`);
    await sleep(5);
    events.push(`end ${name}`);
  };
  await Promise.all([mutex.run('a', work('one')), mutex.run('a', work('two'))]);
  deepEqual(events, ['start one', 'end one', 'start two', 'end two']);
  events.length = 0;
  await Promise.all([mutex.run('a', work('one')), mutex.run('b', work('two'))]);
  deepEqual(events.slice(0, 2), ['start one', 'start two']);
  await rejects(
    mutex.run('a', () => Promise.reject(new Error('failed'))),
    /failed/,
  );
  equal(await quickly(mutex.run('a', async () => 'free')), 'free');
});

test('a semaphore limits parallel work and keeps the order', async () => {
  const slots = new Semaphore(2);
  const [first, second] = [await slots.acquire(), await slots.acquire()];
  const order: number[] = [];
  const enter = async (name: number): Promise<() => void> => {
    const release = await slots.acquire();
    order.push(name);
    return release;
  };
  const controller = new AbortController();
  const third = enter(3);
  const aborted = slots.acquire(controller.signal);
  const fourth = enter(4);
  equal(await quickly(third), PENDING);
  controller.abort();
  await rejects(aborted, { code: 'ABORTED' });
  first();
  first();
  (await third)();
  (await fourth)();
  deepEqual(order, [3, 4]);
  second();
  const free = [await slots.acquire(), await slots.acquire()];
  equal(await quickly(slots.acquire()), PENDING);
  for (const release of free) release();
  const unlimited = new Semaphore(0);
  for (let count = 0; count < 100; count++) await unlimited.acquire();
});
