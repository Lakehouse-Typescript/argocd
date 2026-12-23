/** Reading and merging logs (the cases of `logs_test.go`), with input that arrives in pieces, too late or never. */
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { type LogLine, mergeLogs, readLogLines } from '../../../src/server/application/log-lines.ts';

/** A log that arrives in these pieces. */
const read = (podName: string, ...pieces: readonly (string | Buffer)[]): AsyncIterable<LogLine> =>
  readLogLines(podName, Readable.from(pieces.map((piece) => Buffer.from(piece))));
async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}
const contentsOf = async (lines: AsyncIterable<LogLine>): Promise<string[]> =>
  (await all(lines)).map(({ content }) => content);

test('lines have a time and a pod', async () => {
  const time = '2021-02-09T22:13:45.916570818Z';
  const entry = { podName: 'test', time: { seconds: 1_612_908_825, nanos: 916_570_818 }, timeText: time };
  assert.deepEqual(await all(read('test', `${time} hello\n${time} world`)), [
    { ...entry, content: 'hello' },
    { ...entry, content: 'world' },
  ]);
  await assert.rejects(contentsOf(read('test', 'hello world')), /^ArgoError: parsing time "hello" as /);
});

test('lines arrive in pieces', async () => {
  const text = Buffer.from('2021-02-09T00:00:01Z héllo wörld €\n2021-02-09T00:00:02Z 50%\r100%\n');
  const expected = ['héllo wörld €', '50%', '100%'];
  for (let size = 1; size < text.length; size++) {
    const pieces: Buffer[] = [];
    for (let at = 0; at < text.length; at += size) pieces.push(text.subarray(at, at + size));
    assert.deepEqual(await contentsOf(read('a', ...pieces)), expected, `${size} bytes at a time`);
  }
});

test('a line that never ends is sent in parts', async () => {
  const pieces = [
    '2021-02-09T00:00:01Z ',
    ...Array<string>(100).fill('0123456789'),
    '\n2021-02-09T00:00:02Z x',
  ];
  const stream = Readable.from(pieces.map((piece) => Buffer.from(piece)));
  const lines = await all(readLogLines('a', stream, 100));
  assert.ok(lines.length > 5 && lines.every(({ content }) => content.length <= 120));
  assert.equal(
    lines
      .slice(0, -1)
      .map(({ content }) => content)
      .join(''),
    '0123456789'.repeat(100),
  );
  assert.deepEqual(
    [...new Set(lines.map(({ timeText }) => timeText))],
    ['2021-02-09T00:00:01Z', '2021-02-09T00:00:02Z'],
  );
});

test('logs are merged by time', async () => {
  const first = read('first', '2021-02-09T00:00:01Z 1\n2021-02-09T00:00:03Z 3');
  const second = read('second', '2021-02-09T00:00:02Z 2\n2021-02-09T00:00:04Z 4');
  assert.deepEqual(await contentsOf(mergeLogs([first, second], 1000)), ['1', '2', '3', '4']);
  assert.deepEqual(await contentsOf(mergeLogs([])), []);
});

test('logs that end at any time are merged completely', async () => {
  const slow = async function* (podName: string, second: number, delay: number): AsyncGenerator<LogLine> {
    yield* read(podName, `2021-02-09T00:00:0${second}Z ${second}`);
    await sleep(delay);
  };
  await Promise.all(
    Array.from({ length: 300 }, async (_, index) => {
      const logs = [slow('first', 1, index % 3), slow('second', 2, (index + 1) % 3)];
      // The order may differ here, as the delay is short.
      assert.deepEqual((await contentsOf(mergeLogs(logs, 1))).sort(), ['1', '2']);
    }),
  );
});

test('a silent log does not hold up the others', { timeout: 5000 }, async () => {
  const silent = new PassThrough();
  const merged = mergeLogs([readLogLines('silent', silent), read('a', '2021-02-09T00:00:05Z 5')], 20);
  assert.equal((await merged.next()).value?.content, '5');
  // This is older, but could not be known earlier.
  silent.end('2021-02-09T00:00:01Z 1\n');
  assert.deepEqual(await contentsOf(merged), ['1']);
});

test('a log that fails ends the merged one after its last line', async () => {
  const broken = read('a', '2021-02-09T00:00:01Z 1\nbroken\n');
  const merged = mergeLogs([broken, read('b', '2021-02-09T00:00:02Z 2')], 1000);
  assert.equal((await merged.next()).value?.content, '1');
  await assert.rejects(contentsOf(merged), /parsing time "broken"/);
});

test('nothing is left when the reader leaves', { timeout: 5000 }, async () => {
  const stream = new PassThrough();
  const merged = mergeLogs([readLogLines('a', stream)], 1000);
  const next = merged.next();
  stream.destroy();
  await assert.rejects(next, /Premature close/);

  // More than may wait: the log is read no further until somebody takes the lines.
  let count = 0;
  const endless = async function* (): AsyncGenerator<LogLine> {
    const [line] = await all(read('a', `2021-02-09T00:00:01Z ${'x'.repeat(100_000)}`));
    assert.ok(line);
    for (; ; count++) yield line;
  };
  const endlessly = mergeLogs([endless(), readLogLines('silent', new PassThrough())], 1);
  await endlessly.next();
  await sleep(50);
  assert.ok(count > 10 && count < 200, `${count} lines wait`);
  await endlessly.return();
  const before = count;
  await sleep(20);
  assert.ok(count <= before + 1);
});
