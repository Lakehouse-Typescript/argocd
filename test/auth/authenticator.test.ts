/** Who a request comes from: cookies of plain HTTP requests, anonymous access and links to go back to. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Authenticator, usernameOf } from '../../src/auth/authenticator.ts';
import { encrypt } from '../../src/auth/crypto.ts';
import type { SendRequest } from '../../src/auth/http-client.ts';
import { isAllowedUrl } from '../../src/auth/login-state.ts';
import { SessionManager } from '../../src/auth/session-manager.ts';
import { SsoClient } from '../../src/auth/sso.ts';
import { MemoryTokenStorage } from '../../src/auth/token-storage.ts';
import { ArgoError } from '../../src/errors.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { FakeSource, objectsOf } from '../settings/fake-source.ts';
import { createKey, createToken, publicJwk, scriptOf } from './test-provider.ts';

const ISSUER = 'https://idp.example.com';
const OIDC = `name: Example\nissuer: ${ISSUER}\nclientID: argo\nenableUserInfoGroups: true\nuserInfoPath: /userinfo\n`;
const key = createKey('k1');
const script = scriptOf(ISSUER, [publicJwk(key)]);

const send: SendRequest = async ({ method, url }) => {
  const answer = script[`${method} ${url}`]?.[0];
  if (answer === undefined) throw new ArgoError('UNAVAILABLE', 'connection refused');
  return {
    status: answer.Status,
    statusText: `${answer.Status} OK`,
    contentType: 'application/json',
    location: undefined,
    body: answer.Body,
  };
};

const tokenFor = (sub: string): string =>
  createToken({ iss: ISSUER, aud: 'argo', sub, exp: 4_102_444_800, email: `${sub}@example.com` }, key);

/** Works with a server that has one local user and a provider, whose answer for `alice` is in the cache. */
async function withAuthenticator(
  isAnonymousAllowed: boolean,
  work: (authenticator: Authenticator, sessions: SessionManager) => Promise<void>,
): Promise<void> {
  const world = {
    Data: { url: 'https://argocd.example.com', 'oidc.config': OIDC },
    Secret: { 'server.secretkey': 'a key for tests' },
  };
  const settings = await SettingsManager.open(new FakeSource(objectsOf(world)));
  try {
    const current = settings.getSettings();
    const userInfo = encrypt('{"sub":"alice","groups":["superusers"]}', current.serverEncryptionKey);
    const cache = new Map([['userinfo_response_alice', JSON.stringify(userInfo.toString('base64'))]]);
    const sso = new SsoClient({
      settings: current,
      baseHref: '/',
      cache: {
        get: async (name) => cache.get(name),
        set: async (name, value) => void cache.set(name, value),
        delete: async (name) => void cache.delete(name),
      },
      send,
      env: {},
    });
    const sessions = new SessionManager({
      settings,
      getProject: () => undefined,
      storage: new MemoryTokenStorage(),
      getProvider: () => sso.provider,
      env: {},
    });
    const options = { sessions, getSso: () => sso, isAnonymousAllowed: () => isAnonymousAllowed };
    await work(new Authenticator(options), sessions);
  } finally {
    await settings.close();
  }
}

test('plain requests need the cookie of the user interface', async () => {
  await withAuthenticator(false, async (authenticator, sessions) => {
    const server = createServer(async (request, response) => {
      const claims = await authenticator.authenticateCookie(request, response);
      if (claims !== undefined) response.end(JSON.stringify(claims));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const ask = async (headers: Record<string, string>): Promise<[number, string]> => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { headers });
      return [response.status, (await response.text()).trim()];
    };
    const askWith = (token: string) => ask({ Cookie: `argocd.token=${token}` });
    try {
      assert.deepEqual(await ask({}), [400, 'Auth cookie not found']);
      const token = sessions.create('admin:login', 60_000, 'id');
      assert.deepEqual(await ask({ Authorization: `Bearer ${token}` }), [400, 'Auth cookie not found']);
      assert.deepEqual(await askWith('123456'), [401, 'Invalid token']);
      const [status, body] = await askWith(token);
      assert.equal(status, 200);
      assert.equal(JSON.parse(body).sub, 'admin');
      const [, user] = await askWith(tokenFor('alice'));
      assert.deepEqual(JSON.parse(user).groups, ['superusers']);
      assert.deepEqual(await askWith(tokenFor('bob')), [401, 'Invalid session']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test('with anonymous access a missing or broken session is no reason to refuse', async () => {
  await withAuthenticator(true, async (authenticator, sessions) => {
    for (const token of [undefined, 'a.b.c', tokenFor('bob')]) {
      const { claims, error, isRejected } = await authenticator.authenticate({ token });
      assert.equal(claims, undefined);
      assert.equal(error?.code, 'UNAUTHENTICATED');
      assert.equal(isRejected, false);
    }
    const { claims, error } = await authenticator.authenticate({
      token: sessions.create('admin:login', 0, 'id'),
    });
    assert.equal(error, undefined);
    assert.equal(usernameOf(claims), 'admin');
  });
});

test('names of users', () => {
  assert.equal(usernameOf(undefined), '');
  assert.equal(usernameOf({ iss: 'argocd', sub: 'admin', email: 'x' }), 'admin');
  assert.equal(usernameOf({ iss: 'qux', sub: 'foo', email: 'bar' }), 'bar');
  assert.equal(usernameOf({ iss: 'qux', sub: 'not-foo', federated_claims: { user_id: 'foo' } }), 'foo');
});

test('users only go back to URLs of this server', () => {
  const table: [boolean, string, string[]][] = [
    [true, 'https://localhost:4000', ['https://localhost:4000/']],
    [true, '', ['https://localhost:4000/']],
    [true, 'https://localhost:4000/', ['https://localhost:4000']],
    [true, 'https://localhost:4000', ['https://wherever:4000', 'https://localhost:4000']],
    [false, 'https://localhost:4000', ['https://wherever:4000', 'https://invalid:4000']],
    [false, 'https://localhost:4000/applications', ['https://localhost:4000/argocd']],
    [true, 'https://localhost:4000/argocd/applications', ['https://localhost:4000/argocd']],
    [false, 'https://localhost:4000/argocd/../applications', ['https://localhost:4000/argocd']],
    [false, 'http://localhost:4000', ['https://localhost:4000']],
    [false, 'https://localhost', ['https://localhost:80']],
    [false, 'https://localhost:80/argocd\r\n', ['https://localhost:80/argocd\r\n']],
  ];
  for (const [isAllowed, url, allowed] of table) assert.equal(isAllowedUrl(url, allowed), isAllowed, url);
});
