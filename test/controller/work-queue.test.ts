import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { WorkQueue, type WorkQueueOptions } from '../../src/controller/work-queue.ts';
import { until } from '../cluster/support/cache.ts';

interface Worker {
  queue: WorkQueue;
  /** What was processed, in order. */
  done: string[];
  /** Largest number of keys that were processed at the same time. */
  peak: () => number;
  stop: () => Promise<void>;
}

function startQueue(
  t: TestContext,
  { workers = 2, takes = 5, ...options }: WorkQueueOptions & { workers?: number; takes?: number } = {},
): Worker {
  const queue = new WorkQueue(options);
  const controller = new AbortController();
  const done: string[] = [];
  let peak = 0;
  const work = queue.run(
    workers,
    async (key) => {
      peak = Math.max(peak, queue.running);
      await sleep(takes);
      done.push(key);
      if (key.startsWith('bad')) throw new Error('failed');
    },
    controller.signal,
  );
  const stop = (): Promise<void> => {
    controller.abort();
    return work;
  };
  t.after(stop);
  return { queue, done, peak: () => peak, stop };
}

describe('WorkQueue', { concurrency: true }, () => {
  test('works on each key once, in order, with all workers', async (t) => {
    const { queue, done, peak } = startQueue(t);
    for (const key of ['a', 'b', 'a', 'c', 'b', 'd']) queue.add(key);
    assert.ok(queue.size >= 2);
    await until(() => done.length === 4 && queue.running === 0);
    assert.deepEqual([...done].sort(), ['a', 'b', 'c', 'd']);
    assert.equal(peak(), 2);
  });

  test('works on a key again that was added in the meantime, but never twice at a time', async (t) => {
    const { queue, done, peak } = startQueue(t, { takes: 30 });
    queue.add('a');
    await until(() => queue.running === 1);
    queue.add('a');
    queue.add('a');
    await until(() => done.length === 2);
    await sleep(60);
    assert.deepEqual([done.length, peak(), queue.size], [2, 1, 0]);
  });

  test('the earliest time of a delayed key counts', async (t) => {
    const { queue, done } = startQueue(t);
    const started = performance.now();
    queue.addAfter('a', 10_000);
    queue.addAfter('a', 60);
    queue.addAfter('a', 5000);
    queue.addAfter('b', 0);
    queue.addAfter('later', 2 ** 40);
    await until(() => done.includes('a'));
    assert.ok(performance.now() - started >= 59);
    assert.deepEqual(done, ['b', 'a']);
  });

  test('keys come back after longer pauses, up to a limit, until they are forgotten', async (t) => {
    const limits = { failureCooldownMs: 10_000, baseDelayMs: 40, backoffFactor: 2, maxDelayMs: 100 };
    const { queue, done } = startQueue(t, { limits, takes: 0 });
    const pause = async (): Promise<number> => {
      const [started, count] = [performance.now(), done.length];
      queue.addRateLimited('a');
      await until(() => done.length > count);
      return performance.now() - started;
    };
    const pauses = [await pause(), await pause(), await pause(), await pause()];
    for (const [index, wanted] of [40, 80, 100, 100].entries())
      assert.ok(pauses[index]! >= wanted - 1, `${pauses}`);
    queue.forget('a');
    assert.ok((await pause()) < 80);
  });

  test('a bucket limits all keys together', async (t) => {
    const limits = { bucketSize: 2, bucketQps: 20, baseDelayMs: 0 };
    const { queue, done } = startQueue(t, { limits, takes: 0 });
    const started = performance.now();
    for (const key of ['a', 'b', 'c', 'd']) queue.addRateLimited(key);
    await until(() => done.length === 2);
    await until(() => done.length === 4);
    assert.ok(performance.now() - started >= 95);
  });

  test('stops after the work that is running, and takes nothing more', async (t) => {
    const { queue, done, stop } = startQueue(t, { workers: 1, takes: 30 });
    queue.add('a');
    queue.add('b');
    queue.addAfter('c', 10);
    await until(() => queue.running === 1);
    await stop();
    queue.add('d');
    queue.addAfter('e', 1);
    await sleep(20);
    assert.deepEqual([done, queue.size], [['a'], 0]);
  });
});

// Keep the virtual clock separate from the concurrent real-time cases.
test('WorkQueue goes on after a failure, and tells its observer', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const seen: string[] = [];
  const times: number[] = [];
  const observer = {
    onAdded: () => void seen.push('added'),
    onDelayed: () => void seen.push('delayed'),
    onStarted: (waited: number) => {
      seen.push('started');
      times.push(waited);
    },
    onDone: (worked: number) => {
      seen.push('done');
      times.push(worked);
    },
  };
  const { queue, done } = startQueue(t, { workers: 1, takes: 20, observer });
  queue.add('bad');
  queue.add('good');
  queue.add('good');
  queue.addAfter('late', 30);
  // Each completion resumes the worker through promises before the next tick.
  for (const elapsed of [0, 20, 10, 10, 20]) {
    t.mock.timers.tick(elapsed);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(done, ['bad', 'good', 'late']);
  assert.equal(seen.join(' '), 'added added delayed started done started added done started done');
  assert.deepEqual(times, [0, 20, 20, 20, 10, 20]);
});
