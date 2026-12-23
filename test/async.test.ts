import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapConcurrent, retry, sleep } from '../src/async.ts';
import { createLogger, type LoggerOptions } from '../src/log.ts';

test('sleep ends when it is aborted', async () => {
  const controller = new AbortController();
  const sleeping = sleep(60_000, controller.signal);
  controller.abort();
  await assert.rejects(sleeping, { code: 'ABORTED' });
  await assert.rejects(sleep(1, controller.signal), { code: 'ABORTED' });
});

test('mapConcurrent keeps the order and the limit', async () => {
  let running = 0;
  let most = 0;
  const results = await mapConcurrent([5, 1, 3, 2], 2, async (delay) => {
    most = Math.max(most, ++running);
    await sleep(delay);
    running--;
    return delay * 2;
  });
  assert.deepEqual(results, [10, 2, 6, 4]);
  assert.equal(most, 2);
});

test('mapConcurrent stops after a failure and waits for running work', async () => {
  const started: number[] = [];
  const work = mapConcurrent([0, 1, 2, 3, 4], 2, async (item) => {
    started.push(item);
    await sleep(1);
    if (item === 0) throw new Error('first');
  });
  await assert.rejects(work, { message: 'first' });
  assert.ok(started.length < 5);
});

test('retry repeats only what may succeed', async () => {
  let calls = 0;
  const flaky = async (): Promise<number> => {
    if (++calls < 3) throw new Error('busy');
    return calls;
  };
  assert.equal(await retry(flaky, { attempts: 5, delayMs: 1, isRetryable: () => true }), 3);
  calls = 0;
  await assert.rejects(retry(flaky, { attempts: 2, delayMs: 1, isRetryable: () => true }), {
    message: 'busy',
  });
  calls = 0;
  await assert.rejects(retry(flaky, { attempts: 5, delayMs: 1, isRetryable: () => false }));
  assert.equal(calls, 1);
});

test('log lines have the format of logrus', () => {
  const lines: string[] = [];
  const log = (options: LoggerOptions): void => {
    const logger = createLogger({ ...options, write: (line) => lines.push(line) });
    logger
      .with({ application: 'argocd/web' })
      .warn('two words\nand a line', { error: new Error('no "way"') });
    logger.debug('hidden');
  };
  log({});
  log({ format: 'json' });
  const time = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ';
  assert.match(
    lines[0] ?? '',
    new RegExp(
      `^time="${time}" level=warning msg="two words\\\\nand a line" application=argocd/web error="no \\\\"way\\\\""$`,
    ),
  );
  assert.match(
    lines[1] ?? '',
    new RegExp(
      `^{"application":"argocd/web","error":"no \\\\"way\\\\"","level":"warning","msg":"two words\\\\nand a line","time":"${time}"}$`,
    ),
  );
  assert.equal(lines.length, 2);
});
