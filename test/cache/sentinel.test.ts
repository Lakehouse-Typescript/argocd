import { equal, match, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { Socket } from 'node:net';
import { type TestContext, test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { RedisClient, type RedisClientOptions } from '../../src/cache/index.ts';
import { createLogger } from '../../src/log.ts';
import {
  countCommands,
  freePort,
  needsRedis,
  type RedisServer,
  startFake,
  startRedis,
  startSentinel,
  until,
} from './support.ts';

const PASSWORD = ['--requirepass', 'top-secret', '--masterauth', 'top-secret'];
const SENTINEL_LOGIN = { username: 'watcher', password: 'sentinel-secret' };

interface Installation {
  master: RedisServer;
  replica: RedisServer;
  sentinels: [RedisServer, RedisServer];
  options: RedisClientOptions;
}

/** A master with one replica and two Sentinels that all want passwords. */
async function startInstallation(t: TestContext): Promise<Installation> {
  const master = await startRedis(t, PASSWORD);
  const replica = await startRedis(t, [...PASSWORD, '--replicaof', '127.0.0.1', String(master.port)]);
  const settings = [
    'sentinel auth-pass argocd top-secret',
    `user ${SENTINEL_LOGIN.username} on >${SENTINEL_LOGIN.password} ~* &* +@all`,
  ];
  const sentinels: [RedisServer, RedisServer] = [
    await startSentinel(t, master.port, settings),
    await startSentinel(t, master.port, settings),
  ];
  const options = {
    password: 'top-secret',
    sentinel: { ...SENTINEL_LOGIN, addresses: [sentinels[0].address], masterName: 'argocd' },
  };
  return { master, replica, sentinels, options };
}

/** Sends a command that the client has no method for; returns the raw answer. */
function ask(address: string, login: string[], command: string[]): string {
  const [host = '', port = ''] = address.split(':');
  return execFileSync('redis-cli', [
    '-h',
    host,
    '-p',
    port,
    ...login,
    '--no-auth-warning',
    ...command,
  ]).toString();
}

const SENTINEL_CLI = ['--user', SENTINEL_LOGIN.username, '--pass', SENTINEL_LOGIN.password];
const REDIS_CLI = ['--pass', 'top-secret'];

/** Waits until the Sentinels know the replica and each other, as they can do nothing before. */
async function untilReady({ replica, sentinels }: Installation): Promise<void> {
  for (const { address } of sentinels) {
    await until(() => {
      const state = ask(address, SENTINEL_CLI, ['sentinel', 'master', 'argocd']);
      return /num-slaves\n1\n/.test(state) && /num-other-sentinels\n1\n/.test(state);
    }, 'the sentinels');
    await until(() => {
      const state = ask(address, SENTINEL_CLI, ['sentinel', 'replicas', 'argocd']);
      return state.includes(`port\n${replica.port}\n`) && /master-link-status\nok\n/.test(state);
    }, 'the replica');
  }
}

test('the client follows a failover, also when a sentinel is gone', needsRedis, async (t) => {
  const installation = await startInstallation(t);
  const { master, replica, sentinels, options } = installation;
  const lines: string[] = [];
  const client = new RedisClient({ ...options, logger: createLogger({ write: (line) => lines.push(line) }) });
  t.after(() => client.close());
  await untilReady(installation);

  await client.set('key', 'before', 60_000);
  const received: string[] = [];
  let subscribed = 0;
  const stop = new AbortController();
  const subscription = client.subscribe(
    'news',
    (it) => received.push(it),
    stop.signal,
    () => subscribed++,
  );
  await until(() => subscribed === 1);
  match(ask(master.address, REDIS_CLI, ['get', 'key']), /before/);
  await until(() => ask(replica.address, REDIS_CLI, ['get', 'key']).includes('before'));

  // The master stays alive, but it is not the master anymore.
  ask(sentinels[1].address, SENTINEL_CLI, ['sentinel', 'failover', 'argocd']);
  await until(() => lines.some((line) => line.includes(`The master of Redis is now at ${replica.address}`)));
  await client.set('key', 'after', 60_000);
  match(ask(replica.address, REDIS_CLI, ['get', 'key']), /after/);
  await until(() => subscribed >= 2);
  // Published at the new master, so the subscription must have moved there.
  await until(async () => {
    await client.publish('news', 'hello');
    return received.length > 0;
  });
  stop.abort();
  await subscription;

  // The client was only told about the first Sentinel, but that one knows the other.
  await sentinels[0].stop();
  const other = new RedisClient(options);
  t.after(() => other.close());
  await rejects(other.get('key'), {
    code: 'UNAVAILABLE',
    message: /^all sentinels .* are unreachable: cannot use/,
  });
  ask(replica.address, REDIS_CLI, ['client', 'kill', 'type', 'normal']);
  equal(String(await client.get('key')), 'after');
});

test('sentinels that cannot help', needsRedis, async (t) => {
  const master = await startRedis(t);
  const sentinel = await startSentinel(t, master.port);
  const silent = await startFake(t, () => {});
  const gone = `127.0.0.1:${await freePort()}`;
  const open = (options: RedisClientOptions['sentinel']): RedisClient => {
    const client = new RedisClient({ maxRetries: 0, timeoutMs: 300, ...(options && { sentinel: options }) });
    t.after(() => client.close());
    return client;
  };
  // One good answer is enough, and nobody waits for the others.
  const start = performance.now();
  const client = open({ addresses: [silent.address, gone, sentinel.address], masterName: 'argocd' });
  await client.set('key', 'x', 60_000);
  equal(performance.now() - start < 250, true);
  await rejects(open({ addresses: [sentinel.address], masterName: 'other' }).get('key'), {
    code: 'UNAVAILABLE',
    message: `all sentinels specified in configuration are unreachable: the sentinel at ${sentinel.address} does not know 'other'`,
  });
});

test('nonsense from a sentinel does no harm', async (t) => {
  const answers = [
    '*2\r\n$1\r\nx\r\n$3\r\nabc\r\n',
    '*1\r\n$1\r\nx\r\n',
    ':1\r\n',
    '*2\r\n*0\r\n*0\r\n',
    '-ERR no\r\n',
  ];
  for (const answer of answers) {
    const sentinel = await startFake(t, (socket, data) => socket.write(answer.repeat(countCommands(data))));
    const client = new RedisClient({
      maxRetries: 0,
      sentinel: { addresses: [sentinel.address], masterName: 'argocd' },
    });
    const outcome = await client.get('key').catch((error: Error) => error.name);
    await client.close();
    equal(outcome, 'ArgoError', answer);
  }
});

test('the master changes while the client connects to it', async (t) => {
  const list = (texts: string[]): string =>
    `*${texts.length}\r\n${texts.map((text) => `$${text.length}\r\n${text}\r\n`).join('')}`;
  const newMaster = await startFake(t, (socket) => socket.write('$3\r\nnew\r\n'));
  let master = '';
  const watchers = new Set<Socket>();
  const sentinel = await startFake(t, (socket, data) => {
    if (data.includes('SUBSCRIBE')) {
      socket.write('*3\r\n$9\r\nsubscribe\r\n$14\r\n+switch-master\r\n:1\r\n');
      watchers.add(socket);
    } else {
      socket.write(`${list(master.split(':'))}*0\r\n`);
    }
  });
  const oldMaster = await startFake(t, async (socket) => {
    await until(() => watchers.size > 0);
    const message = ['argocd', ...master.split(':'), ...newMaster.address.split(':')].join(' ');
    master = newMaster.address;
    for (const watcher of watchers) watcher.write(list(['message', '+switch-master', message]));
    await sleep(50);
    socket.write('+OK\r\n');
  });
  master = oldMaster.address;
  // With a password the old master has something to answer before the first command.
  const client = new RedisClient({
    password: 'top-secret',
    sentinel: { addresses: [sentinel.address], masterName: 'argocd' },
  });
  t.after(() => client.close());
  equal(String(await client.get('key')), 'new');
  equal(oldMaster.connections, 1);
});
