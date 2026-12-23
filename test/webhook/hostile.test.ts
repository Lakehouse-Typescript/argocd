/** Requests that no honest sender makes must not harm the server. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { silentLogger } from '../../src/log.ts';
import { parseWebhook } from '../../src/webhook/index.ts';
import { TaskPool } from '../../src/webhook/task-pool.ts';
import { Random, SEED } from '../support/conformance.ts';
import { cases } from './cases.ts';
import { DOCKER_HUB_SECRET, HARBOR_SECRET, NO_SECRETS } from './payloads.ts';
import { start } from './world.ts';

const secrets = { ...NO_SECRETS, harbor: HARBOR_SECRET, dockerHub: DOCKER_HUB_SECRET };

/** Puts something unexpected into a JSON value. */
function damage(value: unknown, random: Random): unknown {
  if (random.chance(0.1))
    return random.pick([
      null,
      0,
      -1,
      1e300,
      '',
      '/',
      'x'.repeat(1000),
      '%%',
      true,
      [],
      {},
      [[]],
      [null],
      '__proto__',
    ]);
  if (Array.isArray(value)) return value.map((item) => damage(item, random));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, damage(item, random)]));
}

test('damaged payloads are refused with an error of our own', () => {
  const random = new Random(SEED);
  const requests = cases.map(({ request }) => request).filter(({ method }) => method === 'POST');
  for (let round = 0; round < 4000; round++) {
    const { method, url, headers, body } = random.pick(requests);
    const text = Buffer.from(body, 'base64').toString();
    let changed = text;
    try {
      changed = JSON.stringify(damage(JSON.parse(text), random));
    } catch {
      changed = text.slice(random.int(text.length));
    }
    const lowerCase = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    );
    try {
      parseWebhook({ method, url, headers: lowerCase, body: Buffer.from(changed) }, secrets);
    } catch (error) {
      assert.match(
        String((error as { code?: unknown }).code),
        /^(INVALID_ARGUMENT|UNAUTHENTICATED)$/,
        changed,
      );
    }
  }
});

test('a connection that breaks in the middle of a body is no problem', async (t) => {
  const [world] = cases;
  assert.ok(world);
  const { handler, patches } = await start(world);
  const server = createServer((request, response) => void handler.handle(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  for (const end of ['destroy', 'resetAndDestroy'] as const) {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write('POST / HTTP/1.1\r\nHost: x\r\nX-GitHub-Event: push\r\nContent-Length: 1000\r\n\r\n{"ref":');
    await sleep(20);
    socket[end]();
  }
  await sleep(20);
  await handler.close();
  assert.deepEqual(patches, []);
});

test('a chunked body without an end is cut off at the limit', async (t) => {
  const [world] = cases;
  assert.ok(world);
  const { handler } = await start({ ...world, maxBytes: 1000 });
  const server = createServer((request, response) => void handler.handle(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write('POST / HTTP/1.1\r\nHost: x\r\nX-GitHub-Event: push\r\nTransfer-Encoding: chunked\r\n\r\n');
  const chunk = `200\r\n${'x'.repeat(512)}\r\n`;
  const timer = setInterval(() => socket.write(chunk), 1);
  t.after(() => clearInterval(timer));
  let answer = '';
  for await (const data of socket) {
    answer += String(data);
    if (answer.includes('MB\n')) break;
  }
  assert.match(answer, /^HTTP\/1.1 400 Bad Request[\s\S]*connection: close/i);
  await handler.close();
});

test('a pool runs a few tasks at a time and all of them before it closes', async () => {
  const pool = new TaskPool({ parallelism: 3, maxWaiting: 5, logger: silentLogger });
  let running = 0;
  let most = 0;
  let done = 0;
  const task = async (): Promise<void> => {
    most = Math.max(most, ++running);
    await sleep(2);
    running--;
    done++;
    if (done === 1) throw new Error('a failure does not stop the others');
  };
  const added = Array.from({ length: 10 }, () => pool.add(task));
  assert.equal(added.filter(Boolean).length, 8);
  pool.addLater(task, 60_000);
  await sleep(30);
  // The workers have ended; another task needs a new one.
  assert.equal(pool.add(task), true);
  await pool.close();
  assert.deepEqual([most, running, done], [3, 0, 10]);
  assert.equal(pool.add(task), false);
});

test('a pool gives up when it has to', async () => {
  const pool = new TaskPool({ parallelism: 1, logger: silentLogger });
  let started = 0;
  for (let i = 0; i < 3; i++)
    pool.add(async (signal) => {
      started++;
      await sleep(60_000, signal);
    });
  await pool.close(AbortSignal.timeout(20));
  assert.equal(started, 1);
});
