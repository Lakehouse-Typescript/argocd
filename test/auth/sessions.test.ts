/** Local users, project tokens, users of a provider and their groups: our checks against those of the original. */
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { hash } from 'bcryptjs';
import type { AppProject } from '../../src/api/types.ts';
import type { JsonObject } from '../../src/json/index.ts';
import type { World } from '../settings/fake-source.ts';
import { Random, SEED } from '../support/conformance.ts';
import { compareScenarios, type Scenario, type Step } from './auth-world.ts';
import {
  createKey,
  createToken,
  jsonAnswer,
  publicJwk,
  type ScriptedAnswer,
  type SigningKey,
  scriptOf,
} from './test-provider.ts';

const random = new Random(SEED);

const SERVER_KEY = 'a key for tests';
const FAR = 4_102_444_800;
const LONG_AGO = 1_600_000_000;
const now = Math.floor(Date.now() / 1000);

const encode = (value: string): string => Buffer.from(value).toString('base64url');

/** A token that the server itself could have made. */
function localToken(claims: JsonObject | string, header: JsonObject = {}, key = SERVER_KEY): string {
  const head = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT', ...header }));
  const text = `${head}.${encode(typeof claims === 'string' ? claims : JSON.stringify(claims))}`;
  const hash = `sha${String(header['alg'] ?? 'HS256').slice(2)}`;
  const isHmac = /^sha(256|384|512)$/.test(hash);
  return `${text}.${isHmac ? createHmac(hash, key).update(text).digest('base64url') : ''}`;
}

const ACCOUNTS = ['admin', 'alice', 'bob', 'carol', 'nobody', 'x'.repeat(33), 'x'.repeat(32), ''];
const PASSWORDS = ['password', 'password', 'wrong', '', 'pässwörd'];

/** Cheap hashes: the tests are not about the costs. */
const hashes = await Promise.all(['password', 'pässwörd'].map((password) => hash(password, 4)));

function randomAccounts(): World {
  const data: Record<string, string> = { url: 'https://argocd.example.com' };
  const secret: Record<string, string> = { 'server.secretkey': SERVER_KEY };
  if (random.chance(0.2)) data['admin.enabled'] = random.pick(['false', 'true']);
  if (random.chance(0.8)) secret['admin.password'] = random.pick(hashes);
  if (random.chance(0.5)) secret['admin.passwordMtime'] = randomMtime();
  for (const name of ['alice', 'bob', 'carol']) {
    data[`accounts.${name}`] = random.pick(['login', 'apiKey', 'apiKey, login', 'apiKey, login', '']);
    if (random.chance(0.2)) data[`accounts.${name}.enabled`] = random.pick(['false', 'true']);
    if (random.chance(0.8)) secret[`accounts.${name}.password`] = random.pick(hashes);
    if (random.chance(0.5)) secret[`accounts.${name}.passwordMtime`] = randomMtime();
    const tokens = random.pick([undefined, [{ id: 'token-1', iat: LONG_AGO }], [{ id: 'token-2', iat: 5 }]]);
    if (tokens) secret[`accounts.${name}.tokens`] = JSON.stringify(tokens);
  }
  return { Data: data, Secret: secret };
}

const randomMtime = (): string =>
  random.pick(['2020-01-01T00:00:00Z', '2025-05-05T05:05:05+02:00', '2099-01-01T00:00:00Z']);

const PROJECT: AppProject = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name: 'default', namespace: 'argocd' },
  spec: {
    sourceRepos: ['*'],
    destinations: [],
    roles: [
      { name: 'ci', policies: [], groups: [], jwtTokens: [{ iat: LONG_AGO, id: 'token-1' }, { iat: 7 }] },
      { name: 'empty', policies: [], groups: [] },
    ],
  },
  status: { jwtTokensByRole: { ci: { items: [{ iat: 9, id: 'token-9' }] } } },
};

const SUBJECTS = [
  'admin',
  'admin:login',
  'admin:apiKey',
  'alice:login',
  'alice:login',
  'alice:apiKey',
  'alice',
  'bob:login',
  'bob:apiKey',
  'carol:other',
  'carol:login:more',
  'nobody:login',
  ':login',
  '',
  'proj:default:ci',
  'proj:default:ci',
  'proj:default:empty',
  'proj:default:missing',
  'proj:missing:ci',
  'proj:default',
  'proj:default:ci:more',
];

const TIMES: unknown[] = [
  FAR,
  now + 86_400,
  now + 100,
  now - 100,
  0,
  -1,
  FAR + 0.5,
  null,
  '5',
  String(FAR),
  {},
  true,
];

function randomLocalToken(): string {
  const claims: JsonObject = {
    iss: 'argocd',
    sub: random.pick(SUBJECTS),
    iat: random.pick([LONG_AGO, LONG_AGO, LONG_AGO, 7, 9, 5]),
    jti: random.pick(['token-1', 'token-1', 'token-2', 'token-9', 'revoked', '']),
  };
  if (random.chance(0.4)) claims['exp'] = random.pick(TIMES);
  if (random.chance(0.4)) claims['nbf'] = random.pick(TIMES);
  if (random.chance(0.1)) claims['iat'] = random.pick(TIMES);
  if (random.chance(0.1)) claims['jti'] = random.pick([5, null, ['token-1']]);
  if (random.chance(0.1)) claims['sub'] = random.pick([5, null, ['admin']]);
  if (random.chance(0.1)) claims['aud'] = random.pick(['argocd', ['x', 'y'], 5, [5]]);
  if (random.chance(0.1)) claims['federated_claims'] = { user_id: 'alice:login', connector_id: 'c' };
  if (random.chance(0.05)) claims['iss'] = random.pick(['ARGOCD', 'sso', '', 5]);
  if (random.chance(0.05)) delete claims[random.pick(Object.keys(claims))];
  const header: JsonObject = random.chance(0.1)
    ? { alg: random.pick(['none', 'HS384', 'HS512', 'RS256', 'hs256', 5, null]) }
    : random.pick([{}, {}, {}, { typ: 'x' }, { kid: '../../x' }, { crit: ['exp'] }]);
  const token = localToken(claims, header, random.chance(0.05) ? 'another key' : SERVER_KEY);
  if (random.chance(0.9)) return token;
  return random.pick([
    `${token}x`,
    `${token}.x`,
    token.slice(0, -5),
    ` ${token}`,
    token.replace('.', '..'),
    `${token}=`,
  ]);
}

const BROKEN_TOKENS = [
  '',
  'x',
  'a.b',
  'a.b.c',
  '..',
  `${encode('{}')}.${encode('{}')}.`,
  `${encode('[]')}.${encode('{}')}.x`,
  `${encode('{"alg":"HS256"}')}.${encode('null')}.x`,
  localToken('null'),
  localToken('[]'),
  localToken('{"iss":"argocd","iss":"x"}'),
  localToken('{"iss":"argocd","sub":"admin:login","jti":"a","iat":1600000000} x'),
  localToken('{"iss":"argocd","sub":"admin:login","jti":"a","iat":1600000000}'),
];

test('tokens of local users and of projects', async () => {
  await compareScenarios('local-tokens', () =>
    Array.from({ length: 150 }, () => {
      const steps: Step[] = [{ Op: 'revoke', ID: 'revoked' }];
      for (let count = 0; count < 12; count++) {
        const Token = random.chance(0.1) ? random.pick(BROKEN_TOKENS) : randomLocalToken();
        steps.push({ Op: random.pick(['verify', 'authenticate'] as const), Token });
      }
      for (let count = 0; count < 4; count++) {
        const Seconds = random.pick([0, -5, 60, 290, 310, 86_400]);
        const ID = random.pick(['token-1', 'token-2', 'revoked', 'other', '']);
        steps.push(
          { Op: 'create', Subject: random.pick(SUBJECTS), Seconds, ID },
          { Op: 'verify', Token: '{token}' },
          { Op: 'authenticate', Authorization: ['Bearer {token}'] },
        );
      }
      return { World: randomAccounts(), Projects: [PROJECT], BaseHRef: '/', Steps: steps };
    }),
  );
});

test('where the token of a request is found', async () => {
  const token = localToken({ iss: 'argocd', sub: 'admin:login', iat: now - 5, jti: 'a' });
  const other = localToken({ iss: 'argocd', sub: 'nobody:login', iat: now - 5, jti: 'a' });
  const [first, second] = [token.slice(0, 40), token.slice(40)];
  const cookies = [
    `argocd.token=${token}`,
    `a=b; argocd.token=${token}; c=d`,
    `argocd.token=${other}; argocd.token=${token}`,
    `argocd.token="${token}"`,
    `argocd.token=2:${first}; argocd.token-1=${second}`,
    `argocd.token-1=${second}; argocd.token=2:${first}`,
    `argocd.token=3:${first}; argocd.token-1=${second}`,
    `argocd.token=1:${token}`,
    `argocd.token=0:${token}`,
    `argocd.token=-1:${token}`,
    `argocd.token=x:${token}`,
    `argocd.token=2:${first}; argocd.token-2=${second}`,
    `argocd.token=2:${first}; argocd.token-1=${second}; argocd.token-1=x`,
    `argocd.token=99999999999999999999:${token}`,
    `argocd.token=1000000:${token}`,
    'argocd.token=',
    'argocd.token',
    'argocd.tokens=x',
    `argocd.token=${token},x=y`,
    `argocd.token= ${token}`,
    '',
  ];
  const headers = [
    [`Bearer ${token}`],
    [`bearer ${token}`],
    [`Bearer  ${token}`],
    [`Basic ${token}`],
    [`Bearer ${other}`, `Bearer ${token}`],
    ['Bearer x', `Bearer ${token}`],
    ['Bearer a.b.c', `Bearer ${token}`],
    [token],
    [`Bearer ${token} `],
    [],
  ];
  await compareScenarios('credentials', () => [
    {
      World: { Data: {}, Secret: { 'server.secretkey': SERVER_KEY } },
      BaseHRef: '/',
      Steps: [
        ...headers.flatMap((Authorization): Step[] => [
          { Op: 'authenticate', Authorization },
          { Op: 'authenticate', Authorization, Cookie: `argocd.token=${token}` },
          { Op: 'authenticate', Authorization, Token: other },
          { Op: 'authenticate', Authorization, Token: '' },
        ]),
        ...cookies.map((Cookie): Step => ({ Op: 'authenticate', Cookie })),
      ],
    },
  ]);
});

test('logins with passwords', async () => {
  await compareScenarios('passwords', () => {
    const attempts = (Username: string, count: number): Step[] =>
      Array.from({ length: count }, () => ({ Op: 'password', Username, Password: 'wrong' }));
    return Array.from({ length: 24 }, (): Scenario => {
      const steps: Step[] = Array.from({ length: 8 }, () => ({
        Op: 'password',
        Username: random.pick(ACCOUNTS),
        Password: random.pick(PASSWORDS),
      }));
      // After five failures nobody can log in, whatever the password.
      steps.push(...attempts('alice', random.pick([0, 4, 5])));
      steps.push({ Op: 'password', Username: 'alice', Password: 'password' });
      steps.push({ Op: 'password', Username: 'alice', Password: 'pässwörd' });
      steps.push(...attempts('alice', 2), { Op: 'password', Username: 'alice', Password: 'password' });
      return { World: randomAccounts(), BaseHRef: '/', Steps: steps };
    });
  });
});

const ISSUER = 'https://idp.example.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const OVERAGE = { _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://x' } } };

const claimsOf = (more: JsonObject = {}): JsonObject => ({
  iss: ISSUER,
  sub: 'user-1',
  aud: 'argo',
  exp: FAR,
  iat: LONG_AGO,
  ...more,
});

const USER_INFO_OPTIONS = [
  'enableUserInfoGroups: true\nuserInfoPath: /userinfo\n',
  'enableUserInfoGroups: true\nuserInfoPath: /userinfo\nuserInfoCacheExpiration: 5m\n',
  'enableUserInfoGroups: true\nuserInfoPath: /userinfo\nuserInfoBaseURL: https://users.example.com\n',
  'enableUserInfoGroups: true\nuserInfoPath: /userinfo\nuserInfoBaseURL: ftp://users.example.com\n',
  'enableUserInfoGroups: true\n',
  'azure:\n  enableUserGroupOverageClaim: true\n',
  'azure:\n  enableUserGroupOverageClaim: true\n  userGroupOverageClaimCacheExpiration: 1h\n',
  'azure:\n  enableUserGroupOverageClaim: true\n  graphApiEndpoint: https://graph.microsoft.us/v1.0/\n',
  'azure:\n  enableUserGroupOverageClaim: true\n  graphApiEndpoint: https://evil.example.com\n',
  '',
];

const failure = (status: number, body: string): ScriptedAnswer => ({
  Status: status,
  Headers: { 'Content-Type': 'text/plain' },
  Body: body,
});

const userInfoAnswers = (): ScriptedAnswer[] => [
  jsonAnswer({ sub: 'user-1', groups: ['a', 'b'] }),
  jsonAnswer({ sub: 'user-1', groups: ['a', 'b'], exp: FAR }),
  jsonAnswer({ sub: 'user-1', groups: 'a' }),
  jsonAnswer({ sub: 'user-1' }),
  jsonAnswer({ sub: 'user-2', groups: ['a'] }),
  jsonAnswer({ groups: ['a'] }),
  jsonAnswer('[1]'),
  jsonAnswer('null'),
  jsonAnswer('{"sub":'),
  failure(401, 'no'),
  failure(500, 'broken'),
  { Status: 302, Headers: { Location: 'https://users.example.com/userinfo' }, Body: '' },
];

const graphAnswers = (): ScriptedAnswer[] => [
  jsonAnswer({ value: ['g1', 'g2'] }),
  jsonAnswer({ value: ['g1', 'g2'], '@odata.context': 'x' }),
  jsonAnswer({ value: [] }),
  jsonAnswer({}),
  jsonAnswer({ value: 'x' }),
  jsonAnswer('x'),
  failure(403, 'forbidden'),
  failure(500, 'x'.repeat(3000)),
];

/** Sessions as the original keeps them. */
const storedSession = (idToken: string, expiry: number, refreshToken = 'refresh-1'): string =>
  JSON.stringify({
    redirect_url: 'https://argocd.example.com/auth/callback',
    token: {
      access_token: 'access-1',
      token_type: 'Bearer',
      ...(refreshToken !== '' && { refresh_token: refreshToken }),
      expiry: new Date(expiry * 1000).toISOString(),
    },
    token_extra_id_token: idToken,
    session_start: new Date(now * 1000 - 60_000).toISOString(),
  });

function randomSsoSession(key: SigningKey): Scenario {
  const options = random.pick(USER_INFO_OPTIONS) + (random.chance(0.3) ? 'refreshTokenThreshold: 10m\n' : '');
  const script = {
    ...scriptOf(ISSUER, [publicJwk(key)]),
    [`GET ${ISSUER}/userinfo`]: [random.pick(userInfoAnswers()), random.pick(userInfoAnswers())],
    'GET https://users.example.com/userinfo': [random.pick(userInfoAnswers())],
    [`POST ${GRAPH}/me/getMemberGroups`]: [random.pick(graphAnswers()), random.pick(graphAnswers())],
    'POST https://graph.microsoft.us/v1.0/me/getMemberGroups': [random.pick(graphAnswers())],
    [`POST ${ISSUER}/token`]: [
      random.pick([
        failure(400, 'no'),
        jsonAnswer({
          access_token: 'access-2',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: createToken(claimsOf({ sid: 's1', jti: random.pick(['new', 'revoked']) }), key),
        }),
      ]),
    ],
  };
  const token = (): string => {
    const more = [
      {},
      { groups: ['from-token'] },
      OVERAGE,
      OVERAGE,
      { _claim_names: OVERAGE._claim_names, groups: ['x'] },
    ];
    const ids = [
      {},
      { jti: 'j1' },
      { jti: 'revoked' },
      { uti: 'revoked' },
      { at_hash: 'revoked' },
      { jti: '' },
    ];
    const times = [{}, {}, {}, { exp: now - 100 }, { exp: now + 60 }, { aud: 'x' }];
    const claims = claimsOf({ sid: 's1', ...random.pick(more), ...random.pick(ids), ...random.pick(times) });
    return createToken(claims, key);
  };
  const accessTokens = [
    localToken({ scp: 'openid User.Read profile' }),
    localToken({ scp: 'openid User.Read profile' }),
    localToken({ scp: ['user.read'] }),
    localToken({ scp: 'User.ReadBasic.All' }),
    localToken({}),
    'opaque',
  ];
  const steps: Step[] = [{ Op: 'revoke', ID: 'revoked' }];
  if (random.chance(0.85))
    steps.push({ Op: 'cache', Key: 'access_token_user-1', Value: random.pick(accessTokens) });
  if (random.chance(0.5)) {
    const refreshToken = random.chance(0.2) ? '' : 'refresh-1';
    const Value = storedSession(token(), random.pick([now - 100, now + 60, now + 7200]), refreshToken);
    steps.push({ Op: 'cache', Key: 'oidc_token_user-1_s1', Value });
  }
  if (random.chance(0.1)) steps.push({ Op: 'cache', Key: 'userinfo_response_user-1', Value: 'broken' });
  if (random.chance(0.1))
    steps.push({
      Op: 'cache',
      Key: 'azure_groups_overage_response_user-1',
      Value: random.pick(['["c"]', '5', '[]']),
    });
  for (let count = 0; count < 4; count++) steps.push({ Op: 'authenticate', Token: token() });
  steps.push(
    { Op: 'verify', Token: token() },
    { Op: 'groups', Claims: claimsOf(random.pick([OVERAGE, {}, { iss: 'argocd' }, { sub: 'user-3' }])) },
    { Op: 'authenticate', Token: localToken({ iss: 'argocd', sub: 'admin:login', iat: now - 5, jti: 'a' }) },
  );
  return {
    World: {
      Data: {
        url: 'https://argocd.example.com',
        'oidc.config': `name: Example\nissuer: ${ISSUER}\nclientID: argo\nclientSecret: x\n${options}`,
      },
      Secret: { 'server.secretkey': SERVER_KEY },
    },
    HTTP: script,
    BaseHRef: '/',
    Steps: steps,
  };
}

test('sessions of a provider, their groups and their renewal', async () => {
  await compareScenarios('sessions', () => {
    const key = createKey('k1');
    return Array.from({ length: 250 }, () => randomSsoSession(key));
  });
});

test('sessions of Dex and without any provider', async () => {
  await compareScenarios('dex-sessions', () => {
    const key = createKey('k1');
    const issuer = 'https://argocd.example.com/api/dex';
    const script = scriptOf('https://dex.example.com:5556/api/dex', [publicJwk(key)], {
      issuer,
      jwks_uri: `${issuer}/keys`,
    });
    const token = (more: JsonObject = {}): string =>
      createToken(claimsOf({ iss: issuer, aud: 'argo-cd', at_hash: 'hash', ...more }), key);
    const steps: Step[] = [
      { Op: 'authenticate', Token: token({ groups: ['a'], federated_claims: { user_id: 'u' } }) },
      { Op: 'authenticate', Token: token({ aud: 'argo-cd-cli' }) },
      { Op: 'authenticate', Token: token({ exp: now - 100 }) },
      { Op: 'authenticate', Token: token({ aud: 'argo-cd-cli', exp: now - 100 }) },
      { Op: 'authenticate', Token: token({ iss: 'https://idp.example.com' }) },
      { Op: 'revoke', ID: 'hash' },
      { Op: 'authenticate', Token: token({ groups: ['a'] }) },
      { Op: 'verify', Token: token({ at_hash: 'other', jti: 'hash' }) },
      { Op: 'verify', Token: token({ at_hash: 'other', exp: now - 100 }) },
    ];
    const dex = 'connectors:\n- type: mock\n  id: mock\n  name: Mock\n';
    const worldOf = (more: Record<string, string>): World => ({
      Data: { url: 'https://argocd.example.com', ...more },
      Secret: { 'server.secretkey': SERVER_KEY },
    });
    return [
      {
        World: worldOf({ 'dex.config': dex }),
        HTTP: script,
        Dex: { Address: 'dex.example.com:5556', TLS: true },
        BaseHRef: '/',
        Steps: steps,
      },
      { World: worldOf({}), BaseHRef: '/', Steps: steps },
    ];
  });
});
