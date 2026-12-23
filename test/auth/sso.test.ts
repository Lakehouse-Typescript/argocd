/** Logins through a provider, played with our client and with that of the original. */
import { test } from 'node:test';
import type { JsonObject } from '../../src/json/index.ts';
import type { World } from '../settings/fake-source.ts';
import { Random, SEED } from '../support/conformance.ts';
import { compareScenarios, type Scenario, type Step } from './auth-world.ts';
import {
  createKey,
  createToken,
  jsonAnswer,
  publicJwk,
  type Script,
  type ScriptedAnswer,
  type SigningKey,
  scriptOf,
} from './test-provider.ts';

const random = new Random(SEED);

const ISSUER = 'https://idp.example.com';
const FAR = 4_102_444_800;
const SECRET = { 'server.secretkey': 'a key for tests', 'oidc.secret': 's3cr&t /+' };
const DEX_CONFIG = 'connectors:\n- type: mock\n  id: mock\n  name: Mock\n';

const configOf = (more: string): string =>
  `name: Example\nissuer: ${ISSUER}\nclientID: argo cd\nclientSecret: $oidc.secret\n${more}`;

const OPTIONS = [
  'enablePKCEAuthentication: true\n',
  'requestedScopes: [openid, "a b"]\n',
  'requestedIDTokenClaims:\n  groups:\n    essential: true\n    values: [a, "<b>"]\n  email: {}\n  acr: {value: x}\n',
  'domainHint: " example.com "\n',
  'allowedAudiences: [other, argo cd]\n',
  'refreshTokenThreshold: 1000000h\n',
  'refreshTokenThreshold: 5m\n',
  'enableUserInfoGroups: true\nuserInfoPath: /userinfo\n',
  'azure:\n  useWorkloadIdentity: true\n',
];

const URLS = [
  { url: 'https://argocd.example.com' },
  { url: 'https://argocd.example.com/base/' },
  { url: 'http://argocd.example.com' },
  {
    url: 'https://argocd.example.com',
    additionalUrls: '- https://two.example.com\n- https://three.example.com/cd\n',
  },
  { url: 'https://argocd.example.com', 'users.session.duration': '1h' },
];

const TARGETS = [
  '/auth/login',
  '/auth/login?return_url=https%3A%2F%2Fargocd.example.com%2Fapplications%3Fa%3Db%26c%3D%22d',
  '/auth/login?return_url=https://argocd.example.com/base/x',
  '/auth/login?return_url=https://argocd.example.com/base/../x',
  '/auth/login?return_url=https://argocd.example.com:443/',
  '/auth/login?return_url=https://evil.example.com/',
  '/auth/login?return_url=/applications',
  '/auth/login?return_url=//evil.example.com',
  '/auth/login?return_url=https://two.example.com',
  '/auth/login?return_url=https://three.example.com/cdx',
  '/auth/login?return_url=https://argocd.example.com/%0d%0aX:y',
  '/auth/login?return_url=https://argocd.example.com/%C3%A4%3Cscript%3E',
  '/base/auth/login?return_url=javascript:alert(1)',
];
const HOSTS = [
  'argocd.example.com',
  'argocd.example.com',
  'two.example.com',
  'three.example.com',
  'x.example.com',
];

const claimsOf = (more: JsonObject = {}): JsonObject => ({
  iss: ISSUER,
  sub: 'user-1',
  aud: 'argo cd',
  exp: FAR,
  iat: 1_600_000_000,
  ...more,
});

const CLAIMS: JsonObject[] = [
  {},
  { sid: 's1', groups: ['a', 'b'], email: 'user@example.com' },
  { exp: 1_600_000_100 },
  { aud: 'somebody else' },
  { aud: ['x', 'argo cd'], federated_claims: { connector_id: 'c', user_id: 'u' } },
  { filler: 'x'.repeat(9000) },
];

/** Answers of a token endpoint. */
function tokenAnswers(key: SigningKey): ScriptedAnswer[] {
  const idToken = createToken(claimsOf(random.pick(CLAIMS)), key);
  const token = { access_token: 'access-1', token_type: 'Bearer', id_token: idToken };
  const form = new URLSearchParams({ ...token, refresh_token: 'r', expires_in: '60' });
  const failure = {
    Status: 400,
    Headers: { 'Content-Type': 'application/json' },
    Body: '{"error":"invalid_grant","error_description":"no \\"good\\"","error_uri":"https://x"}',
  };
  const answers: ScriptedAnswer[][] = [
    [jsonAnswer(token)],
    [jsonAnswer(token)],
    [jsonAnswer(token)],
    [jsonAnswer({ ...token, refresh_token: 'refresh-1', expires_in: 3600 })],
    [jsonAnswer({ ...token, refresh_token: 'refresh-1', expires_in: 1 })],
    [jsonAnswer({ ...token, refresh_token: 'refresh-1', expires_in: '3600' })],
    [failure, jsonAnswer({ ...token, refresh_token: 'refresh-1', expires_in: 300 })],
    [failure],
    [jsonAnswer({ error: 'invalid_client' })],
    [jsonAnswer({ access_token: 'a' })],
    [jsonAnswer({ id_token: idToken })],
    [jsonAnswer({ ...token, id_token: 5 })],
    [jsonAnswer({ ...token, expires_in: 'soon' })],
    [jsonAnswer('{"access_token":')],
    [{ Status: 200, Headers: { 'Content-Type': 'text/plain; charset=utf-8' }, Body: form.toString() }],
    [
      {
        Status: 200,
        Headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        Body: 'access_token=x&token_type=y',
      },
    ],
    [{ Status: 503, Headers: { 'Content-Type': 'text/html' }, Body: '<h1>busy</h1>' }],
    [{ Status: 307, Headers: { Location: `${ISSUER}/token2` }, Body: '' }],
    [{ Status: 302, Headers: { Location: `${ISSUER}/token2` }, Body: '' }],
  ];
  return random.pick(answers);
}

let refreshes = 0;

/**
 * New tokens. Each access token is different: when it stays the same, the original does not store the new refresh
 * token and lifetime that came with it, and we do.
 */
const refreshed = (key: SigningKey): ScriptedAnswer =>
  jsonAnswer({
    access_token: `refreshed-${++refreshes}`,
    token_type: 'bearer',
    id_token: createToken(claimsOf({ sid: 's1', n: 2 }), key),
    expires_in: 600,
  });

const CALLBACKS: (() => Step)[] = [
  () => callback('/auth/callback?code=c0de&state={state}'),
  () => callback('/auth/callback?code=c0de&state={state}'),
  () => callback('/auth/callback?code=c0de&state={state}'),
  () => callback('/auth/callback?code=c0de&state={state}'),
  () => callback('/auth/callback?code=c0de&state=other'),
  () => callback('/auth/callback?code=c0de'),
  () => ({ ...callback('/auth/callback?code=c0de&state={state}'), Headers: {} }),
  () => ({
    ...callback('/auth/callback?code=c0de&state={state}'),
    Headers: {
      Cookie: random.pick(['argocd.oauthstate=zz', 'argocd.oauthstate=abc', 'argocd.oauthstate=00ff']),
    },
  }),
  () => callback('/auth/callback?error=access_denied&error_description=%3Cb%3E%22no%27'),
  () => callback('/auth/callback'),
  () => callback('/auth/callback?state={state}'),
  () => callback('/auth/callback?state=other'),
  () => ({
    ...callback('/auth/callback?state=ignored'),
    Method: 'POST',
    Body: 'code=c0de&state={state}',
    Headers: {
      Cookie: 'argocd.oauthstate={stateCookie}',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  }),
];

const callback = (target: string): Step => ({
  Op: 'callback',
  Method: 'GET',
  Host: random.pick(HOSTS),
  Target: target,
  Headers: { Cookie: 'a=b; argocd.oauthstate={stateCookie}' },
});

const PROVIDERS: JsonObject[] = [
  {},
  {},
  {},
  {},
  { response_types_supported: ['id_token'] },
  { authorization_endpoint: `${ISSUER}/authorize?tenant=x` },
  { response_types_supported: null },
];

function randomWorld(): World {
  const options = random.chance(0.8)
    ? configOf(OPTIONS.filter(() => random.chance(0.25)).join(''))
    : undefined;
  const Data = { ...random.pick(URLS) };
  if (options === undefined) return { Data: { ...Data, 'dex.config': DEX_CONFIG }, Secret: SECRET };
  return { Data: { ...Data, 'oidc.config': options }, Secret: SECRET };
}

function randomLogin(key: SigningKey): Scenario {
  const world = randomWorld();
  const isDex = world.Data?.['oidc.config'] === undefined;
  const issuer = isDex ? `${(world.Data?.['url'] ?? '').replace(/\/$/, '')}/api/dex` : ISSUER;
  const base = isDex ? issuer.replace(/^https?:\/\/[^/]*/, 'https://dex.example.com:5556') : issuer;
  const token = isDex
    ? [
        jsonAnswer({
          access_token: 'a',
          id_token: createToken({ ...claimsOf(), iss: issuer, aud: 'argo-cd' }, key),
        }),
      ]
    : [...tokenAnswers(key), refreshed(key), refreshed(key)];
  const script: Script = {
    ...scriptOf(base, [publicJwk(key)], {
      ...random.pick(PROVIDERS),
      ...(isDex && {
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/keys`,
      }),
    }),
    [`POST ${base}/token`]: token,
    [`POST ${base}/token2`]: [refreshed(key), refreshed(key), refreshed(key)],
    [`GET ${base}/token2`]: [refreshed(key), refreshed(key), refreshed(key)],
    [`GET ${base}/userinfo`]: [jsonAnswer({ sub: 'user-1', groups: ['from-user-info'] })],
  };
  if (random.chance(0.05)) delete script[`GET ${base}/.well-known/openid-configuration`];
  const session = claimsOf({ sid: 's1' });
  return {
    World: world,
    HTTP: script,
    BaseHRef: random.pick(['/', '/', '/base', '/base/']),
    ...(isDex && { Dex: { Address: 'dex.example.com:5556', TLS: true } }),
    Steps: [
      { Op: 'login', Method: 'GET', Host: random.pick(HOSTS), Target: random.pick(TARGETS), Headers: {} },
      random.pick(CALLBACKS)(),
      { Op: 'groups', Claims: session },
      { Op: 'refresh', Claims: session },
      { Op: 'refresh', Claims: session },
      { Op: 'refresh', Claims: claimsOf() },
    ],
  };
}

test('logins with random settings, providers and callbacks work like those of the original', async () => {
  await compareScenarios('logins', () => {
    const key = createKey('k1');
    return Array.from({ length: 400 }, () => randomLogin(key));
  });
});
