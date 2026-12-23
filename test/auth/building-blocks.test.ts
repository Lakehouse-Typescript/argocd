/** Cookies, claims, passwords, encryption, limits and shared revocations. The tables are those of the original. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mock, test } from 'node:test';
import { sleep } from '../../src/async.ts';
import {
  groupsOf,
  isMember,
  looksLikeToken,
  numberClaim,
  optionalNumberClaim,
  userIdentifier,
} from '../../src/auth/claims.ts';
import { cookiesOf, joinCookies, setTokenCookie, splitCookie, TOKEN_COOKIE } from '../../src/auth/cookies.ts';
import { decrypt, encrypt, keyFromPassphrase, keyFromSecret } from '../../src/auth/crypto.ts';
import { LoginAttempts } from '../../src/auth/login-attempts.ts';
import { hashPassword, verifyPassword } from '../../src/auth/password.ts';
import { createLoginLimiter, SessionManager } from '../../src/auth/session-manager.ts';
import {
  MemoryTokenStorage,
  type RevocationStore,
  SharedTokenStorage,
} from '../../src/auth/token-storage.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { FakeSource, objectsOf } from '../settings/fake-source.ts';
import { Random, SEED } from '../support/conformance.ts';
import { recorded } from './auth-world.ts';

const MAX_LENGTH = 4093;

/** What the browser sends back. */
const asCookies = (lines: readonly string[]) =>
  cookiesOf({ headers: { cookie: lines.map((line) => line.split(';')[0]).join('; ') } });

test('long values are split into cookies and put together again', () => {
  assert.deepEqual(splitCookie('foo', 'bar', [], {}), ['foo=bar']);
  assert.deepEqual(splitCookie('foo', 'bar', ['SameSite=lax', 'httpOnly'], {}), [
    'foo=bar; SameSite=lax; httpOnly',
  ]);
  assert.throws(() => splitCookie('foo', '_'.repeat((MAX_LENGTH - 5) * 20), [], {}), {
    message:
      'the authentication token is 81760 characters long and requires 21 cookies but the max number of cookies is 20. Contact your Argo CD administrator to increase the max number of cookies',
  });
  const value = '_'.repeat((MAX_LENGTH - 6) * 4);
  const cookies = splitCookie('foo', value, [], {});
  assert.equal(cookies.length, 4);
  assert.match(cookies[0] ?? '', /^foo=4:_+$/);
  assert.equal(joinCookies('foo', asCookies(['bar=other', ...cookies.toReversed()])), value);
  assert.throws(
    () => splitCookie('foo', value, [], { ARGOCD_MAX_COOKIE_NUMBER: '3' }),
    /max number of cookies is 3/,
  );
  assert.equal(
    splitCookie('foo', '_'.repeat(MAX_LENGTH * 25), [], { ARGOCD_MAX_COOKIE_NUMBER: '30' }).length,
    26,
  );
});

test('the cookie with the token', () => {
  const linesOf = (token: string, baseHref: string, isSecure: boolean): unknown => {
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    setTokenCookie(response, token, { baseHref, isSecure }, {});
    return response.getHeader('Set-Cookie');
  };
  const table = [
    ['insecure-token', '', false, 'path=/; SameSite=lax; httpOnly'],
    ['secure-token', '', true, 'path=/; SameSite=lax; httpOnly; Secure'],
    ['token-with-path', '/app', false, 'path=/app; SameSite=lax; httpOnly'],
    ['secure-token-with-path', 'app/', true, 'path=/app; SameSite=lax; httpOnly; Secure'],
    ['complex-path-token', '///api/v1/auth///', false, 'path=/api/v1/auth; SameSite=lax; httpOnly'],
  ] as const;
  for (const [token, baseHref, isSecure, attributes] of table)
    assert.deepEqual([linesOf(token, baseHref, isSecure)].flat(), [
      `${TOKEN_COOKIE}=${token}; ${attributes}`,
    ]);
  const long = 'x'.repeat(10_000);
  assert.equal(joinCookies(TOKEN_COOKIE, asCookies(linesOf(long, '/', true) as string[])), long);
  assert.throws(
    () => linesOf('x'.repeat(100_000), '/', true),
    /^ArgoError: error creating cookie metadata: the auth/,
  );
});

test('claims are read like in the original', () => {
  assert.deepEqual(groupsOf({ groups: 'my-org:my-team' }, ['groups']), ['my-org:my-team']);
  assert.deepEqual(groupsOf({ a: ['x'], b: ['y', 5, null, 'z'] }, ['a', 'b', 'c']), ['x', 'y', 'z']);
  assert.deepEqual(groupsOf({}, ['groups', '__proto__', 'constructor']), []);
  assert.equal(isMember({}, [], ['groups']), false);
  assert.equal(isMember({ groups: [''] }, ['my-group'], ['groups']), false);
  assert.equal(isMember({ groups: ['my-group'] }, [''], ['groups']), false);
  assert.equal(isMember({ groups: ['my-group'] }, ['my-group'], ['groups']), true);

  const identifiers = [
    [{ sub: 'ignored:login', federated_claims: { user_id: 'dex-user' } }, 'dex-user'],
    [{ sub: 'test:apiKey', federated_claims: { user_id: '' } }, 'test:apiKey'],
    [{ sub: 'admin:login' }, 'admin:login'],
    [{}, ''],
    [undefined, ''],
    [{ sub: null }, ''],
    [{ sub: 'test:apiKey', federated_claims: 'invalid' }, 'test:apiKey'],
  ] as const;
  for (const [claims, expected] of identifiers) assert.equal(userIdentifier(claims), expected);

  assert.equal(numberClaim({ iat: 1_606_831_200 }, 'iat'), 1_606_831_200);
  assert.throws(() => numberClaim({}, 'iat'), { message: 'token does not have iat claim' });
  assert.throws(() => numberClaim({ iat: 'x' }, 'iat'), { message: "iat 'x' is not a number" });
  assert.equal(optionalNumberClaim({ exp: 5.9 }, 'exp'), 5);
  assert.equal(optionalNumberClaim({ exp: '5' }, 'exp'), undefined);

  const texts = ['foo.bar.foo', 'foo.bar.foo.bar', 'foo.bar', 'foo', ''];
  assert.deepEqual(texts.map(looksLikeToken), [true, true, false, false, false]);
});

test('passwords', async () => {
  const password = 'Hello, world!';
  const hash = await hashPassword(password);
  assert.match(hash, /^\$2[ab]\$10\$/);
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword(password, `extradata12345${hash}`), false);
  assert.equal(await verifyPassword(password, password), false);
  assert.equal(await verifyPassword('', ''), false);
  assert.equal(await verifyPassword('', hash), false);
  await assert.rejects(hashPassword(''), { message: 'blank passwords are not allowed' });
  await assert.rejects(hashPassword('ä'.repeat(37)), { message: 'bcrypt: password length exceeds 72 bytes' });
});

test('encrypted data can be exchanged with the original', async () => {
  const legacy =
    '6878410ae899125516b98977f862bd403590adda747b5532b33cf04605406f64b031806f4f6cc5ddcd1196bab76210bb8289e25e979873';
  const key = Buffer.from('0123456789abcdef0123456789abcdef');
  assert.equal(decrypt(Buffer.from(legacy, 'hex'), key).toString(), 'encrypted before the switch');
  assert.throws(() => decrypt(Buffer.from('short'), key), { message: 'data length is less than nonce size' });
  assert.throws(() => decrypt(encrypt('test', key), randomBytes(32)), /message authentication failed/);

  const random = new Random(SEED);
  const cases = await recorded('encryption', 'crypt', () =>
    Array.from({ length: 200 }, () => {
      const secret = randomBytes(Math.floor(random.next() * 40));
      const derived = random.chance(0.5) ? keyFromSecret(secret, 'info') : keyFromPassphrase(secret);
      const plain = randomBytes(Math.floor(random.next() * 100)).toString('base64');
      const encrypted = encrypt(plain, derived);
      const at = Math.floor(random.next() * encrypted.length);
      if (random.chance(0.3)) encrypted[at] = (encrypted[at] ?? 0) ^ (1 << Math.floor(random.next() * 8));
      const cut = random.chance(0.2) ? encrypted.subarray(0, at) : encrypted;
      const toText = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
      return { Key: toText(derived), Encrypted: toText(cut), Plain: plain };
    }),
  );
  const bytes = (text: string): Buffer => Buffer.from(text, 'base64');
  for (const { input, answer } of cases) {
    if (answer.error !== undefined) {
      assert.throws(() => decrypt(bytes(input.Encrypted), bytes(input.Key)), { message: answer.error });
      continue;
    }
    const { plain, encrypted } = answer.result as { plain: string; encrypted: string };
    assert.equal(decrypt(bytes(input.Encrypted), bytes(input.Key)).toString(), plain);
    assert.equal(decrypt(bytes(encrypted), bytes(input.Key)).toString(), input.Plain);
  }
});

test('failed logins are counted, forgotten and limited', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const attempts = new LoginAttempts({});
  for (let count = 1; count <= 5; count++) {
    assert.equal(attempts.isBlocked('alice'), false);
    attempts.addFailure('alice');
    assert.equal(attempts.countOf('alice'), count);
  }
  assert.equal(attempts.isBlocked('alice'), true);
  assert.equal(attempts.isBlocked('bob'), false);
  t.mock.timers.setTime(1_000_000 + 300_000);
  assert.equal(attempts.isBlocked('alice'), true);
  t.mock.timers.setTime(1_000_000 + 300_001);
  assert.equal(attempts.isBlocked('alice'), false);
  attempts.addFailure('bob');
  assert.equal(attempts.countOf('alice'), 0);
  attempts.addSuccess('bob');
  assert.equal(attempts.countOf('bob'), 0);

  const small = new LoginAttempts({
    ARGOCD_SESSION_MAX_CACHE_SIZE: '5',
    ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT: '2',
  });
  const names = ['admin', ...Array.from({ length: 50 }, (_, index) => `invalid${index}`)];
  for (const name of names) small.addFailure(name);
  assert.equal(names.filter((name) => small.countOf(name) > 0).length, 5);
  small.addFailure('admin');
  assert.equal(small.isBlocked('admin'), true);

  const endless = new LoginAttempts({
    ARGOCD_SESSION_FAILURE_WINDOW_SECONDS: '0',
    ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT: '1',
  });
  endless.addFailure('alice');
  t.mock.timers.setTime(1e12);
  assert.equal(endless.isBlocked('alice'), true);
});

test('many logins at once do not get around the limit', async () => {
  const world = {
    Secret: { 'server.secretkey': 'a key for tests', 'admin.password': await hashPassword('password') },
  };
  const settings = await SettingsManager.open(new FakeSource(objectsOf(world)));
  const waits: number[] = [];
  const sessions = new SessionManager({
    settings,
    getProject: () => undefined,
    storage: new MemoryTokenStorage(),
    getProvider: () => undefined,
    env: { ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT: '3' },
    sleep: async (milliseconds) => void waits.push(milliseconds),
  });
  try {
    await sessions.verifyPassword('admin', 'password');
    const wrong = Array.from({ length: 10 }, () => sessions.verifyPassword('admin', 'wrong'));
    const results = await Promise.allSettled([...wrong, sessions.verifyPassword('admin', 'password')]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.message, 'Invalid username or password');
    }
    // Every answer takes its time, also those that are quick to find.
    assert.equal(waits.length, 12);
    assert.ok(waits.every((wait) => wait > 0 && wait <= 1000));
  } finally {
    await settings.close();
  }
});

test('the number of logins at the same time is limited', () => {
  const enter = createLoginLimiter({
    ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT: '4',
    ARGOCD_API_SERVER_REPLICAS: '2',
  });
  const leave = enter();
  enter();
  assert.throws(enter, { message: 'Invalid username or password', code: 'UNAUTHENTICATED' });
  leave();
  leave();
  enter();
  assert.throws(enter);
  const unlimited = createLoginLimiter({ ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT: '0' });
  for (let count = 0; count < 1000; count++) unlimited();
});

/** Redis for some replicas of the server. */
class FakeStore implements RevocationStore {
  readonly entries = new Map<string, number>();
  readonly #listeners = new Set<(message: string) => void>();
  scans = 0;
  isDown = false;

  async set(key: string, _value: string, ttlMs: number): Promise<void> {
    if (this.isDown) throw new Error('connection refused');
    this.entries.set(key, ttlMs);
  }

  async publish(_channel: string, message: string): Promise<void> {
    for (const listener of this.#listeners) listener(message);
  }

  async keys(prefix: string): Promise<string[]> {
    this.scans++;
    if (this.isDown) throw new Error('connection refused');
    return [...this.entries.keys()].filter((key) => key.startsWith(prefix));
  }

  async subscribe(channel: string, onMessage: (message: string) => void, signal: AbortSignal): Promise<void> {
    assert.equal(channel, 'new-revoked-token');
    this.#listeners.add(onMessage);
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    this.#listeners.delete(onMessage);
  }
}

const until = async (check: () => boolean): Promise<void> => {
  for (let count = 0; count < 500 && !check(); count++) await sleep(2);
  assert.ok(check());
};

test('all replicas learn about revoked tokens', async () => {
  const store = new FakeStore();
  store.entries.set('revoked-token|abc', 1000);
  store.entries.set('other|x', 1000);
  const options = { syncIntervalMs: 5, retryDelayMs: 5 };
  const [first, second] = [new SharedTokenStorage(store, options), new SharedTokenStorage(store, options)];
  await Promise.all([first.start(), second.start()]);
  try {
    assert.equal(first.isRevoked('abc'), true);
    assert.equal(first.isRevoked('x'), false);
    await first.revoke('def', 60_000);
    assert.equal(first.isRevoked('def'), true);
    assert.equal(second.isRevoked('def'), true);
    assert.equal(store.entries.get('revoked-token|def'), 60_000);

    // A lost message is made up for by the next scan, and an expired entry is forgotten.
    store.entries.set('revoked-token|lost', 1000);
    store.entries.delete('revoked-token|abc');
    await until(() => second.isRevoked('lost') && !second.isRevoked('abc'));

    // Without a connection what is known stays.
    store.isDown = true;
    const { scans } = store;
    await until(() => store.scans > scans + 3);
    assert.equal(second.isRevoked('lost'), true);
    await assert.rejects(first.revoke('local', 1000), /connection refused/);
    assert.equal(first.isRevoked('local'), true);
    store.isDown = false;
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
  const { scans } = store;
  await sleep(30);
  assert.equal(store.scans, scans);
});

test('revoked tokens are forgotten when they end', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1000 });
  try {
    const storage = new MemoryTokenStorage();
    await storage.revoke('a', 500);
    assert.equal(storage.isRevoked('a'), true);
    mock.timers.setTime(1500);
    assert.equal(storage.isRevoked('a'), false);
  } finally {
    mock.timers.reset();
  }
});
