import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { inspect } from 'node:util';
import { sleep } from '../../src/async.ts';
import { RedisClient, type RedisClientOptions, type RedisMetrics } from '../../src/cache/index.ts';
import { ArgoError } from '../../src/errors.ts';
import { createLogger } from '../../src/log.ts';
import {
  countCommands,
  createCertificate,
  freePort,
  needsRedis,
  startFake,
  startRedis,
  temporaryDirectory,
  until,
} from './support.ts';

function connect(t: TestContext, options: RedisClientOptions): RedisClient {
  const client = new RedisClient(options);
  t.after(() => client.close());
  return client;
}

test('commands', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const client = connect(t, { address });
  equal(await client.get('missing'), undefined);
  const bytes = Buffer.from([0, 255, 13, 10]);
  await client.set('bytes', bytes, 60_000);
  deepEqual(await client.get('bytes'), bytes);
  await client.set('text', 'grün', 60_000);
  equal(String(await client.get('text')), 'grün');

  await client.set('short', 'x', 20);
  await until(async () => (await client.get('short')) === undefined);
  await client.set('text', 'over', 0);
  equal(await client.get('text'), undefined);

  equal(await client.setIfAbsent('lock', 'one', 60_000), true);
  equal(await client.setIfAbsent('lock', 'two', 60_000), false);
  equal(await client.setIfAbsent('never', 'x', 0), false);
  equal(String(await client.get('lock')), 'one');
  equal(await client.rename('lock', 'moved'), true);
  equal(await client.rename('lock', 'moved'), false);
  equal(String(await client.get('moved')), 'one');
  await client.delete('moved');
  equal(await client.get('moved'), undefined);
});

test('keys are found by their prefix, whatever characters it has', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const client = connect(t, { address });
  const names = Array.from({ length: 25_000 }, (_, i) => `token|${i}`);
  await Promise.all([...names, 'to*en|1', 'other'].map((name) => client.set(name, '', 60_000)));
  deepEqual((await client.keys('token|')).sort(), names.sort());
  deepEqual(await client.keys('to*en|'), ['to*en|1']);
  deepEqual(await client.keys('[a]\\'), []);
});

test('commands that are not waited for get their own answers', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const client = connect(t, { address });
  const numbers = Array.from({ length: 5_000 }, (_, i) => i);
  await Promise.all(numbers.map((i) => client.set(`key-${i}`, 'x'.repeat(i), 60_000)));
  const values = await Promise.all(numbers.map((i) => client.get(`key-${i}`)));
  deepEqual(
    values.map((value) => value?.length),
    numbers,
  );
  const failures = numbers
    .slice(0, 100)
    .map((i) => (i % 2 ? client.get(`key-${i}`) : client.rename('none', 'x')));
  deepEqual((await Promise.all(failures)).slice(0, 4).map(String), ['false', 'x', 'false', 'xxx']);
});

test('logging in and choosing a database', needsRedis, async (t) => {
  const withPassword = await startRedis(t, ['--requirepass', 'top-secret']);
  const withUser = await startRedis(t, ['--user', 'argocd', 'on', '>top-secret', '~*', '&*', '+@all']);
  const { address } = withPassword;
  const second = connect(t, { address, password: 'top-secret', database: 2 });
  await second.set('key', 'two', 60_000);
  equal(await connect(t, { address, password: 'top-secret' }).get('key'), undefined);
  equal(String(await connect(t, { address, password: 'top-secret', database: 2 }).get('key')), 'two');

  const user = { address: withUser.address, username: 'argocd', password: 'top-secret' };
  await connect(t, user).set('key', 'x', 60_000);
  // Like the library of the original: a password that the server does not ask for does no harm.
  await connect(t, { address: withUser.address, password: 'top-secret' }).set('key', 'x', 60_000);

  await rejects(connect(t, { address }).get('key'), { code: 'UNAVAILABLE', message: /^NOAUTH/ });
  for (const wrong of [
    { address, password: 'wrong-secret' },
    { ...user, password: 'wrong-secret' },
  ]) {
    const client = connect(t, wrong);
    const error = await client.get('key').then(
      () => undefined,
      (reason: unknown) => reason,
    );
    ok(error instanceof ArgoError);
    equal(
      error.message,
      'failed to authenticate: WRONGPASS invalid username-password pair or user is disabled.',
    );
    ok(!`${inspect(error, { depth: 9 })}${inspect(client, { depth: 9 })}`.includes('wrong-secret'));
  }
  await rejects(
    connect(t, { ...user, database: 99 }).get('key'),
    /^RedisReplyError: ERR DB index is out of range/,
  );
});

test('servers that do not know HELLO, or repeat the password', async (t) => {
  const old = await startFake(t, (socket, data) => {
    if (data.includes('HELLO'))
      socket.write(
        '-ERR unknown command `HELLO`, with args beginning with: `2`, `AUTH`, `default`, `pw`, \r\n',
      );
    else if (data.includes('AUTH'))
      socket.write(data === '*3\r\n$4\r\nAUTH\r\n$2\r\nme\r\n$2\r\npw\r\n' ? '+OK\r\n' : '-ERR no\r\n');
    else socket.write('$-1\r\n');
  });
  equal(await connect(t, { address: old.address, username: 'me', password: 'pw' }).get('key'), undefined);
  const talkative = await startFake(t, (socket) => socket.write('-ERR pw-secret is wrong\r\n'));
  await rejects(connect(t, { address: talkative.address, password: 'pw-secret' }).get('key'), {
    code: 'CONFIG_INVALID',
    message: 'failed to authenticate: ERR *** is wrong',
  });
});

test('commands survive a restart of the server', needsRedis, async (t) => {
  const server = await startRedis(t);
  const client = connect(t, { address: server.address });
  await client.set('key', 'x', 60_000);
  server.freeze();
  const pending = Array.from({ length: 100 }, (_, i) => client.set(`key-${i}`, 'x', 60_000));
  await sleep(20);
  await server.stop();
  const later = client.set('later', 'x', 60_000);
  await sleep(200);
  await server.start();
  await Promise.all([...pending, later]);
  equal((await client.keys('key-')).length, 100);
});

test('a connection that breaks in the middle of an answer', async (t) => {
  const server = await startFake(t, (socket, data, connection) => {
    if (connection > 2) socket.write('$5\r\nhello\r\n'.repeat(countCommands(data)));
    else socket.end(connection === 1 ? '$5\r\nhe' : '$5\r\nhello\r\n$5');
  });
  const client = connect(t, { address: server.address });
  deepEqual((await Promise.all([client.get('a'), client.get('b')])).map(String), ['hello', 'hello']);
  ok(server.connections >= 2);
});

test('refusals that pass are tried again, others are not', async (t) => {
  const transient = [
    'LOADING Redis is loading the dataset in memory',
    "READONLY You can't write against a read only replica.",
    'MASTERDOWN Link with MASTER is down',
    'ERR max number of clients reached',
  ];
  for (const refusal of transient) {
    let answers = 0;
    const server = await startFake(t, (socket) =>
      socket.write(answers++ < 3 ? `-${refusal}\r\n` : '+OK\r\n'),
    );
    await connect(t, { address: server.address }).set('key', 'x', 60_000);
    // Behind a proxy a new connection leads to the new master.
    equal(server.connections, refusal.startsWith('READONLY') ? 4 : 1);
    equal(answers, 4);
    answers = -10;
    await rejects(connect(t, { address: server.address, maxRetries: 2 }).get('key'), { message: refusal });
    equal(answers, -7);
  }
  let commands = 0;
  const strict = await startFake(t, (socket, data) => {
    commands += countCommands(data);
    socket.write('-WRONGTYPE Operation against a key holding the wrong kind of value\r\n');
  });
  await rejects(connect(t, { address: strict.address }).get('key'), {
    name: 'RedisReplyError',
    kind: 'WRONGTYPE',
  });
  equal(commands, 1);
});

test('a server that does not answer', async (t) => {
  const silent = await startFake(t, () => {});
  const client = connect(t, { address: silent.address, timeoutMs: 50, maxRetries: 1 });
  await rejects(client.get('key'), {
    code: 'TIMEOUT',
    message: `Redis at ${silent.address} did not answer within 50 ms`,
  });
  equal(silent.connections, 2);
  // An idle connection may be silent for as long as it likes, and a slow answer may take its time.
  const slow = await startFake(t, async (socket) => {
    for (const piece of ['$6\r', '\nab', 'cd', 'ef', '\r\n']) {
      socket.write(piece);
      await sleep(30);
    }
  });
  const patient = connect(t, { address: slow.address, timeoutMs: 60, maxRetries: 0 });
  equal(String(await patient.get('key')), 'abcdef');
  await sleep(150);
  equal(String(await patient.get('key')), 'abcdef');
  equal(slow.connections, 1);
});

test('a busy process does not take its own delay for that of the server', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const client = connect(t, { address, timeoutMs: 100, maxRetries: 0 });
  await client.set('key', 'x', 60_000);
  const value = client.get('key');
  await new Promise((resolve) => process.nextTick(resolve));
  const end = performance.now() + 300;
  while (performance.now() < end);
  equal(String(await value), 'x');
});

test('a server that cannot be reached', async (t) => {
  const address = `127.0.0.1:${await freePort()}`;
  await rejects(connect(t, { address, maxRetries: 0 }).get('key'), {
    code: 'UNAVAILABLE',
    message: `cannot use Redis at ${address}: connect ECONNREFUSED ${address}`,
  });
  await rejects(connect(t, { address: 'redis.invalid:6379', maxRetries: 0 }).get('key'), {
    code: 'UNAVAILABLE',
    message: /^cannot use Redis at redis.invalid:6379: getaddrinfo/,
  });
  for (const wrong of ['redis', 'redis:', 'redis:0', 'redis:65536', 'a:b:1', 'http://redis:1'])
    throws(() => new RedisClient({ address: wrong }), {
      code: 'CONFIG_INVALID',
      message: /must be host:port/,
    });
});

test(
  'while the server is gone commands fail at once, and work again when it is back',
  needsRedis,
  async (t) => {
    const server = await startRedis(t);
    const client = connect(t, { address: server.address, maxRetries: 1 });
    await client.set('key', 'x', 60_000);
    await server.stop();
    // The first failure takes its time, since the server may only be starting again.
    await rejects(client.get('key'), { code: 'UNAVAILABLE' });
    const start = performance.now();
    for (let i = 0; i < 100; i++) await rejects(client.get('key'), { code: 'UNAVAILABLE' });
    ok(performance.now() - start < 300);
    await server.start();
    await until(async () =>
      client.get('key').then(
        () => true,
        () => false,
      ),
    );
    await client.set('key', 'y', 60_000);
    equal(String(await client.get('key')), 'y');
  },
);

test('commands do not wait for a server that does not answer', async (t) => {
  let isSilent = true;
  const server = await startFake(t, (socket) => {
    if (!isSilent) socket.write('$1\r\nx\r\n');
  });
  const client = connect(t, { address: server.address, timeoutMs: 50, maxRetries: 0 });
  await rejects(client.get('key'), { code: 'TIMEOUT' });
  const start = performance.now();
  for (let i = 0; i < 100; i++) await rejects(client.get('key'), { code: 'TIMEOUT' });
  ok(performance.now() - start < 45);
  isSilent = false;
  await until(async () =>
    client.get('key').then(
      () => true,
      () => false,
    ),
  );
});

test('hostile answers end the connection and nothing else', async (t) => {
  const answers = [
    '$-1\r\n$5\r\nextra\r\n',
    '!\r\n',
    ':1\r\n',
    '$999999999\r\n',
    '*2\r\n$1\r\n0\r\n:5\r\n',
    '+OK\r\n',
  ];
  for (const answer of answers) {
    const server = await startFake(t, (socket) => socket.write(answer));
    const client = connect(t, { address: server.address, maxRetries: 0, maxReplySize: 1_000_000 });
    // The first answer is complete, but then comes one that nobody has asked for.
    if (answer.startsWith('$-1')) equal(await client.get('key'), undefined);
    else
      await rejects(client.get('key'), { code: 'UNAVAILABLE', message: /invalid reply from Redis/ }, answer);
    if (!answer.startsWith('*')) await rejects(client.keys('key'), { code: 'UNAVAILABLE' }, answer);
  }
});

test('callers may give up', async (t) => {
  const silent = await startFake(t, () => {});
  const client = connect(t, { address: silent.address });
  await rejects(client.get('key', AbortSignal.abort()), { code: 'ABORTED' });
  equal(silent.connections, 0);
  const pending = client.get('key', AbortSignal.timeout(20));
  const other = client.get('key');
  await rejects(pending, { code: 'ABORTED', message: 'operation was aborted' });
  // The answer to a command that nobody waits for anymore goes to nobody else.
  const answering = await startFake(t, async (socket, data) => {
    if (data.includes('slow')) await sleep(50);
    socket.write(`$4\r\n${data.includes('slow') ? 'slow' : 'fast'}\r\n`);
  });
  const second = connect(t, { address: answering.address });
  await rejects(second.get('slow', AbortSignal.timeout(20)), { code: 'ABORTED' });
  await sleep(50);
  equal(String(await second.get('fast')), 'fast');
  await client.close();
  await rejects(other, { code: 'FAILED_PRECONDITION', message: 'the Redis client is closed' });
});

test('after closing nothing goes on', async (t) => {
  const { address } = await startFake(t, () => {});
  const client = new RedisClient({ address });
  const pending = [client.get('a'), client.get('b')];
  const subscription = client.subscribe('news', () => {}, new AbortController().signal);
  const ended = Promise.allSettled([...pending, subscription]);
  await sleep(20);
  await client.close();
  await client.close();
  for (const { status } of await ended) equal(status, 'rejected');
  const closed = { code: 'FAILED_PRECONDITION' };
  await rejects(client.get('c'), closed);
  await rejects(
    client.subscribe('news', () => {}, new AbortController().signal),
    closed,
  );
  // Also when the client is closed while it connects.
  const early = new RedisClient({ address: '127.0.0.1:1' });
  const command = early.get('key');
  await Promise.all([rejects(command, closed), early.close()]);
  const disposed = new RedisClient({ address });
  await Promise.all([rejects(disposed.get('key'), closed), disposed[Symbol.asyncDispose]()]);
});

test('measurements have the names and the meaning of the original', needsRedis, async (t) => {
  const { address } = await startRedis(t);
  const seen: string[] = [];
  const metrics: RedisMetrics = {
    redisRequest(command, isFailed, milliseconds) {
      ok(milliseconds >= 0);
      seen.push(`${command} ${isFailed}`);
    },
  };
  const client = connect(t, { address, metrics, password: 'not-needed', database: 1 });
  await client.set('key', 'x', 1_000);
  await client.setIfAbsent('key', 'x', 1_000);
  await client.get('missing');
  await client.rename('missing', 'new');
  await client.delete('key');
  await client.publish('news', '');
  await client.keys('key');
  const faulty = connect(t, { address: 'redis.invalid:12345', metrics, maxRetries: 0 });
  await rejects(faulty.get('key'));
  deepEqual(seen, [
    ...['set false', 'set false', 'get false', 'rename false', 'del false', 'publish false', 'scan false'],
    'get true',
  ]);
});

test('messages', needsRedis, async (t) => {
  const server = await startRedis(t);
  const lines: string[] = [];
  const logger = createLogger({ write: (line) => lines.push(line) });
  const client = connect(t, { address: server.address, logger });
  const received: string[] = [];
  let subscribed = 0;
  const listen = (channel: string, name: string, signal: AbortSignal): Promise<void> =>
    client.subscribe(
      channel,
      (message) => received.push(`${name} ${message}`),
      signal,
      () => subscribed++,
    );
  const [first, second, third] = [new AbortController(), new AbortController(), new AbortController()];
  const subscriptions = [
    listen('news', 'first', first.signal),
    listen('news', 'second', second.signal),
    listen('other', 'third', third.signal),
  ];
  await until(() => subscribed === 3);
  // Somebody who comes later gets messages at once.
  const fourth = new AbortController();
  subscriptions.push(listen('news', 'fourth', fourth.signal));
  equal(subscribed, 4);
  fourth.abort();
  await subscriptions[3];

  await client.publish('news', 'one');
  await client.publish('other', 'grün');
  await until(() => received.length === 3);
  deepEqual(received.splice(0), ['first one', 'second one', 'third grün']);

  first.abort();
  await subscriptions[0];
  await client.publish('news', 'two');
  await until(() => received.length === 1);
  deepEqual(received.splice(0), ['second two']);

  // The connection comes back by itself, and listeners get to know.
  await server.stop();
  await sleep(150);
  await server.start();
  await until(() => subscribed === 6);
  await client.publish('news', 'three');
  await until(() => received.length === 1);
  deepEqual(received.splice(0), ['second three']);
  equal(lines.length, 1);
  match(lines[0] ?? '', /level=warning msg="Lost the subscriptions to Redis, connecting again: /);

  second.abort();
  third.abort();
  await Promise.all(subscriptions);
  await client.publish('news', 'four');
  await client.subscribe('news', () => {}, AbortSignal.abort());
  // A callback that throws ends its own subscription only.
  const both = [
    client.subscribe(
      'news',
      () => {
        throw new Error('failed callback');
      },
      new AbortController().signal,
      () => subscribed++,
    ),
    listen('news', 'fifth', fifthSignal(t)),
  ];
  both[1]?.catch(() => {});
  await until(() => subscribed === 8);
  await client.publish('news', 'five');
  await rejects(both[0] ?? Promise.resolve(), /failed callback/);
  await client.publish('news', 'six');
  await until(() => received.length === 2);
  deepEqual(received, ['fifth five', 'fifth six']);
});

function fifthSignal(t: TestContext): AbortSignal {
  const controller = new AbortController();
  t.after(() => controller.abort());
  return controller.signal;
}

test('a subscription notices that the server is gone without a word', needsRedis, async (t) => {
  const server = await startRedis(t);
  const client = connect(t, { address: server.address, timeoutMs: 100 });
  let subscribed = 0;
  const { signal } = new AbortController();
  client
    .subscribe(
      'news',
      () => {},
      signal,
      () => subscribed++,
    )
    .catch(() => {});
  await until(() => subscribed === 1);
  server.freeze();
  await sleep(3_300);
  server.unfreeze();
  await until(() => subscribed === 2);
});

test('TLS', needsRedis, async (t) => {
  const server = createCertificate(t, 'DNS:localhost,IP:127.0.0.1');
  const wrongName = createCertificate(t, 'DNS:redis.example.com');
  const client = createCertificate(t, 'DNS:client');
  const start = (certificate: { cert: string; key: string }, port: number): Promise<{ port: number }> =>
    startRedis(
      t,
      [
        ...['--port', '0', '--tls-port', String(port), '--tls-cert-file', certificate.cert],
        ...['--tls-key-file', certificate.key, '--tls-ca-cert-file', client.cert],
      ],
      port,
    );
  const text = (path: string): string => readFileSync(path, 'utf8');
  const identity = { certificate: text(client.cert), key: text(client.key) };
  const { port } = await start(server, await freePort());
  const ca = text(server.cert);
  for (const address of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    const redis = connect(t, { address, tls: { ca, ...identity } });
    await redis.set('key', 'x'.repeat(100_000), 60_000);
    equal((await redis.get('key'))?.length, 100_000);
    let isSubscribed = false;
    const stop = new AbortController();
    const subscription = redis.subscribe(
      'news',
      () => stop.abort(),
      stop.signal,
      () => (isSubscribed = true),
    );
    await until(() => isSubscribed);
    await redis.publish('news', '');
    await subscription;
  }
  const address = `localhost:${port}`;
  equal((await connect(t, { address, tls: { isInsecure: true, ...identity } }).get('key'))?.length, 100_000);
  const refused = (options: RedisClientOptions, message: RegExp): Promise<void> =>
    rejects(connect(t, { maxRetries: 0, timeoutMs: 500, ...options }).get('key'), { message });
  await refused({ address, tls: { ca: text(wrongName.cert), ...identity } }, /self-signed certificate/);
  await refused({ address, tls: { ...identity } }, /self-signed certificate/);
  await refused({ address, tls: { ca } }, /certificate required|has closed the connection|ECONNRESET/);
  await refused({ address }, /has closed the connection|ECONNRESET|did not answer|invalid reply/);
  const other = await start(wrongName, await freePort());
  const wrong = { address: `localhost:${other.port}`, tls: { ca: text(wrongName.cert), ...identity } };
  await refused(wrong, /does not match certificate's altnames/);
  for (const nothing of ['', 'no certificate'])
    throws(() => new RedisClient({ tls: { ca: nothing } }), { message: /contain no certificate/ });
  throws(() => new RedisClient({ tls: { certificate: 'x', key: 'top-secret' } }), {
    code: 'CONFIG_INVALID',
    message: /^the certificates for Redis are not valid: (?!.*top-secret)/,
  });
});

test('a Unix socket', needsRedis, async (t) => {
  const path = join(temporaryDirectory(t), 'redis.sock');
  await startRedis(t, ['--unixsocket', path]);
  const client = connect(t, { address: path });
  await client.set('key', 'x', 60_000);
  equal(String(await client.get('key')), 'x');
});
