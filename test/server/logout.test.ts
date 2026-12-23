/** The logout page, with the tables of `server/logout/logout_test.go`. */
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Claims } from '../../src/auth/index.ts';
import { silentLogger } from '../../src/log.ts';
import { createLogoutHandler, logoutUrl } from '../../src/server/http/logout.ts';
import { send } from './scene.ts';
import { openSettings, serve } from './support.ts';

const TOKEN = 'header.payload.signature';
const HOME = 'http://localhost:4000';
const PROVIDER = 'https://login.example.com/oauth2/v1/logout';
const WITH_TOKEN = `${PROVIDER}?id_token_hint={{token}}&post_logout_redirect_uri={{logoutRedirectURL}}`;
const oidcConfig = (logoutURL = ''): string =>
  JSON.stringify({ name: 'Example', issuer: 'https://login.example.com', logoutURL });

test('URLs of providers', () => {
  const table: [template: string, expected: string][] = [
    [PROVIDER, PROVIDER],
    [`${PROVIDER}?id_token_hint={{token}}`, `${PROVIDER}?id_token_hint=${TOKEN}`],
    [`${PROVIDER}?to={{logoutRedirectURL}}`, `${PROVIDER}?to=${HOME}`],
    [WITH_TOKEN, `${PROVIDER}?id_token_hint=${TOKEN}&post_logout_redirect_uri=${HOME}`],
  ];
  for (const [template, expected] of table) assert.equal(logoutUrl(template, TOKEN, HOME), expected);
});

interface Case {
  readonly config: Record<string, string>;
  readonly rootPath?: string;
  readonly claims?: Claims;
  readonly token?: string;
  readonly host?: string;
}

/** What the handler answers and which tokens it revokes. */
async function logOut(t: TestContext, { config, rootPath = '', claims = {}, token = TOKEN, host }: Case) {
  const { settings } = await openSettings(t, { Data: config });
  const revoked: string[] = [];
  const handler = createLogoutHandler({
    settings,
    rootPath,
    baseHref: '/argo',
    logger: silentLogger,
    sessions: {
      verify: async (text) => {
        if (text !== TOKEN) throw new Error('invalid jwt');
        return { claims, renewed: undefined };
      },
      revoke: async (id) => void revoked.push(id),
    },
  });
  const url = await serve(t, handler);
  const { status, headers } = await send(url, {
    path: '/auth/logout',
    headers: { host: host ?? 'localhost:4000', cookie: `argocd.token=${token}; other=1` },
  });
  return { status, location: headers.location, cookies: headers['set-cookie'], revoked };
}

test('where the logout leads to', async (t) => {
  const url = { url: HOME };
  const two = { url: HOME, additionalUrls: '- http://argocd.example.com' };
  const okta = { claims: { iss: 'okta' } };
  const local = { claims: { iss: 'argocd' } };
  const back = (to: string): string => `${PROVIDER}?id_token_hint=${TOKEN}&post_logout_redirect_uri=${to}`;
  const table: Record<string, [Case, string]> = {
    Dex: [{ config: { ...url, 'dex.config': 'connectors: []' }, claims: { iss: 'dev' } }, HOME],
    OIDC: [{ config: { ...url, 'oidc.config': oidcConfig(WITH_TOKEN) }, ...okta }, back(HOME)],
    'OIDC without a URL': [
      { config: { 'oidc.config': oidcConfig(WITH_TOKEN) }, ...okta, rootPath: 'argocd' },
      back(`${HOME}/argocd`),
    ],
    'local user': [{ config: url, ...local }, HOME],
    'local user with OIDC': [{ config: { ...url, 'oidc.config': oidcConfig(WITH_TOKEN) }, ...local }, HOME],
    'invalid token': [{ config: url, token: 'x.y.z' }, HOME],
    'OIDC without a page for the logout': [
      { config: { ...url, 'oidc.config': oidcConfig() }, ...okta },
      HOME,
    ],
    'first of several URLs': [{ config: two, ...okta }, HOME],
    'second of several URLs': [
      { config: two, ...okta, host: 'argocd.example.com' },
      'http://argocd.example.com',
    ],
    'another host': [{ config: two, ...okta, host: 'evil.example.com' }, HOME],
  };
  for (const [name, [input, expected]] of Object.entries(table))
    await t.test(name, async (t) => {
      const { status, location, cookies } = await logOut(t, input);
      assert.equal(status, 303);
      assert.equal(location, expected);
      assert.deepEqual(cookies, ['argocd.token=; Path=/argo']);
    });
  await t.test('no token', async (t) => {
    const { status, location } = await logOut(t, { config: url, token: '' });
    assert.deepEqual([status, location], [400, undefined]);
  });
});

test('which token is revoked', async (t) => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const table: [claims: Claims, revoked: string[]][] = [
    [{ iss: 'argocd', jti: 'token-id-123', exp }, ['token-id-123']],
    [{ iss: 'dex', at_hash: 'dex-at-hash-456', exp }, ['dex-at-hash-456']],
    [{ iss: 'argocd', jti: 'primary-jti', at_hash: 'secondary-at-hash', exp }, ['primary-jti']],
    [{ iss: 'argocd', exp }, []],
    [{ iss: 'argocd', jti: 'old', exp: exp - 7200 }, []],
    [{ iss: 'argocd', jti: 'without-end' }, []],
  ];
  for (const [claims, revoked] of table)
    assert.deepEqual((await logOut(t, { config: { url: HOME }, claims })).revoked, revoked);
});
