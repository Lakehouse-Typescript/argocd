/** Opening the cache with credentials and certificates from files: `TestLoadRedisCreds…` of `util/cache/cache_test.go`. */
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { inspect } from 'node:util';
import {
  type CacheOptions,
  cacheOptionsFromEnv,
  openCache,
  type RedisTlsFiles,
} from '../../src/cache/index.ts';
import type { Environment } from '../../src/env.ts';
import { createLogger } from '../../src/log.ts';
import {
  countCommands,
  createCertificate,
  freePort,
  needsRedis,
  startFake,
  startRedis,
  temporaryDirectory,
} from './support.ts';

const HOUR = 60 * 60_000;

const VARIABLES = {
  REDIS_PASSWORD: 'mypassword',
  REDIS_USERNAME: 'myuser',
  REDIS_SENTINEL_USERNAME: 'sentineluser',
  REDIS_SENTINEL_PASSWORD: 'sentinelpass',
};

/** Opens the cache, uses it, and returns the logins that a Sentinel and a server have seen. */
async function loginsOf(t: TestContext, env: Environment): Promise<string[]> {
  const logins: string[] = [];
  const note = (data: string): void => {
    for (const [, user, password] of data.matchAll(/AUTH\r\n\$\d+\r\n(.*)\r\n\$\d+\r\n(.*)\r\n/g))
      logins.push(`${user}:${password}`);
  };
  const server = await startFake(t, (socket, data) => {
    note(data);
    socket.write('$1\r\n1\r\n'.repeat(countCommands(data)));
  });
  const [host = '', port = ''] = server.address.split(':');
  const sentinel = await startFake(t, (socket, data) => {
    note(data);
    if (data.includes('get-master-addr'))
      socket.write(`*2\r\n$${host.length}\r\n${host}\r\n$${port.length}\r\n${port}\r\n*0\r\n`);
    else socket.write('+OK\r\n'.repeat(countCommands(data)));
  });
  const options = cacheOptionsFromEnv({
    ...env,
    REDIS_COMPRESSION: 'none',
    REDIS_SENTINEL_HOSTS: sentinel.address,
  });
  const cache = await openCache(options);
  equal(await cache.client.get('key'), '1');
  await cache.close();
  return [...new Set(logins)].sort();
}

function credentialFiles(t: TestContext, files: Record<string, string>): string {
  const directory = temporaryDirectory(t);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content);
  return directory;
}

test('credentials from variables, from files, and from both', async (t) => {
  deepEqual(await loginsOf(t, VARIABLES), ['myuser:mypassword', 'sentineluser:sentinelpass']);
  const directory = credentialFiles(t, {
    auth: 'filepassword\n',
    auth_username: 'fileuser',
    sentinel_username: 'filesentineluser',
    sentinel_auth: ' filesentinelpass ',
  });
  const expected = ['filesentineluser:filesentinelpass', 'fileuser:filepassword'];
  deepEqual(await loginsOf(t, { REDIS_CREDS_DIR_PATH: directory }), expected);
  deepEqual(await loginsOf(t, { ...VARIABLES, REDIS_CREDS_DIR_PATH: directory }), expected);
  // With a directory, variables do not stand in for missing files.
  const passwordOnly = credentialFiles(t, { auth: 'filepassword' });
  deepEqual(await loginsOf(t, { ...VARIABLES, REDIS_CREDS_DIR_PATH: passwordOnly }), [
    'default:filepassword',
  ]);
  deepEqual(await loginsOf(t, {}), []);
});

test('credentials that cannot be read', async (t) => {
  await rejects(openCache(cacheOptionsFromEnv({ REDIS_CREDS_DIR_PATH: '/not/existing' })), {
    code: 'CONFIG_INVALID',
    message:
      /^failed to access Redis credentials: mount path "\/not\/existing" does not exist or is inaccessible: /,
  });
  // A directory in place of the file, as the superuser can read every file.
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, 'auth'));
  await rejects(openCache(cacheOptionsFromEnv({ REDIS_CREDS_DIR_PATH: directory })), {
    code: 'CONFIG_INVALID',
    message: /^failed to access Redis credential file .*\/auth: /,
  });
});

test('certificates from files', needsRedis, async (t) => {
  const server = createCertificate(t, 'DNS:localhost');
  const client = createCertificate(t, 'DNS:client');
  const port = await freePort();
  await startRedis(
    t,
    [
      ...['--port', '0', '--tls-port', String(port), '--tls-cert-file', server.cert],
      ...['--tls-key-file', server.key, '--tls-ca-cert-file', client.cert],
    ],
    port,
  );
  const withTls = (tls: RedisTlsFiles): CacheOptions => {
    const options = cacheOptionsFromEnv({ REDIS_SERVER: `localhost:${port}` });
    return { ...options, redis: options.redis && { ...options.redis, maxRetries: 0, tls } };
  };
  const identity = { certificateFile: client.cert, keyFile: client.key };
  for (const trust of [{ caFile: server.cert }, { isInsecure: true }]) {
    const cache = await openCache(withTls({ ...identity, ...trust }));
    await cache.client.set('key', '1', HOUR);
    equal(await cache.client.get('key'), '1');
    await cache.close();
  }
  // By default the authorities of the system are trusted, and they do not know this server.
  const distrustful = await openCache(withTls(identity));
  await rejects(distrustful.client.get('key'), /self-signed certificate/);
  await distrustful.close();

  const missing = { code: 'CONFIG_INVALID', message: /^cannot read the certificates for Redis: ENOENT/ };
  await rejects(openCache(withTls({ caFile: '/not/existing' })), missing);
  await rejects(openCache(withTls({ certificateFile: client.cert })), missing);
  await rejects(openCache(withTls({ certificateFile: client.cert, keyFile: server.key })), {
    code: 'CONFIG_INVALID',
    message: /^the certificates for Redis are not valid: /,
  });
});

test('a cache without Redis', async () => {
  const cache = await openCache({ ...cacheOptionsFromEnv({}), redis: undefined }, { isTwoLevel: true });
  equal(cache.redis, undefined);
  await cache.items.set('key', '1', HOUR);
  equal(await cache.client.get('key|1.8.3'), '1');
  await cache[Symbol.asyncDispose]();
});

test('no secrets in logs and errors', async (t) => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  // Servers that repeat what they were sent.
  const server = await startFake(t, (socket, data) =>
    socket.write(`-ERR ${data.replaceAll('\r\n', ' ')}\r\n`),
  );
  for (const env of [{ REDIS_SERVER: server.address }, { REDIS_SENTINEL_HOSTS: server.address }]) {
    const cache = await openCache(cacheOptionsFromEnv({ ...VARIABLES, ...env, REDIS_RETRY_COUNT: '1' }), {
      logger,
    });
    const stop = new AbortController();
    const subscription = cache.pubSub.subscribe('news', () => {}, stop.signal);
    const error: unknown = await cache.client.get('key').catch((reason: unknown) => reason);
    stop.abort();
    await subscription;
    match(String(error), /failed to authenticate/);
    ok(!/mypassword|sentinelpass/.test(inspect([error, cache], { depth: 20 })));
    await cache.close();
  }
  ok(lines.length > 0);
  ok(!/mypassword|sentinelpass/.test(lines.join()), lines.join());
});
