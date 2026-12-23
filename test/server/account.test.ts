/** Accounts, sessions and the user interface's settings: the same answers as the original, whoever asks. */
import { type TestContext, test } from 'node:test';
import { createKey, createToken, discoveryOf, publicJwk } from '../auth/test-provider.ts';
import { asEverybody, compareScene, type Step, tokenOf } from './scene.ts';
import { serve } from './support.ts';

const USERS = [undefined, 'admin:login', 'alice:login', 'robot', 'proj:guestbook:deployer'];

const config = {
  'accounts.alice': 'login, apiKey',
  'accounts.robot': 'apiKey',
  'accounts.off': 'login, apiKey',
  'accounts.off.enabled': 'false',
  'accounts.bob': 'login',
  'accounts.carol': 'apiKey',
};
const secret = {
  'accounts.alice.password': '$2b$04$vlalcoPC4EoWBmE.9y/SZ.3Wi9AMWVWGC2K87OKtiEORN76GZHVXy',
  'accounts.alice.passwordMtime': '2021-01-01T00:00:00Z',
  'accounts.robot.tokens':
    '[{"id":"id-of-robot","iat":1700000000},{"id":"old","iat":1600000000,"exp":1600000001}]',
  'accounts.carol.tokens': 'not json',
};
const rbac = {
  'policy.csv': `p, alice, accounts, get, bob, allow
p, alice, accounts, update, bob, allow
p, alice, accounts, update, robot, allow
p, robot, accounts, *, robot, allow`,
};

const guestbook = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name: 'guestbook' },
  spec: {
    roles: [
      {
        name: 'deployer',
        policies: ['p, proj:guestbook:deployer, applications, get, guestbook/*, allow'],
        jwtTokens: [{ iat: 1_700_000_000, id: 'id-of-proj:guestbook:deployer' }],
      },
    ],
  },
};

test('accounts as different users', async (t) => {
  const gets = [
    '/api/v1/account',
    ...['admin', 'alice', 'bob', 'robot', 'off', 'missing'].map((name) => `/api/v1/account/${name}`),
    '/api/v1/account/can-i/accounts/get/bob',
    '/api/v1/account/can-i/clusters/get/*',
    '/api/v1/account/can-i/clusters/fly/https%3A%2F%2Fkubernetes.default.svc',
    '/api/v1/account/can-i/applications/get/guestbook/web',
    '/api/v1/account/can-i/applications/get/guestbook%2Fweb',
    '/api/v1/account/can-i/nonsense/get/x',
    '/api/v1/session/userinfo',
    '/api/v1/settings',
    '/api/v1/settings/plugins',
    '/api/v1/unknown',
    '/api/v1/account/can-i/accounts/get',
  ];
  await compareScene(t, 'accounts', {
    config,
    secret,
    rbac,
    objects: [guestbook],
    steps: asEverybody([...USERS, 'off:login', 'ghost:login'], ...gets.map((path) => ({ path }))),
  });
});

test('anonymous users have the default role', async (t) => {
  await compareScene(t, 'anonymous', {
    config: { ...config, 'users.anonymous.enabled': 'true' },
    secret,
    rbac: { 'policy.default': 'role:readonly' },
    objects: [guestbook],
    steps: asEverybody(
      [undefined, 'ghost:login', 'alice:login'],
      { path: '/api/v1/account' },
      { path: '/api/v1/account/bob' },
      { path: '/api/v1/session/userinfo' },
      { path: '/api/v1/settings' },
      { path: '/api/v1/projects' },
      { path: '/api/v1/clusters' },
      { path: '/api/v1/account/can-i/accounts/update/bob' },
      { method: 'POST', path: '/api/v1/account/bob/token', body: {} },
    ),
  });
});

test('without authentication everybody is allowed everything', async (t) => {
  await compareScene(t, 'disable-auth', {
    config,
    secret,
    objects: [guestbook],
    flags: ['--disable-auth'],
    options: { disableAuth: true },
    steps: asEverybody(
      [undefined, 'ghost:login', 'alice:login'],
      { path: '/api/v1/account/bob' },
      { path: '/api/v1/session/userinfo' },
      { path: '/api/v1/settings' },
      { path: '/api/v1/clusters' },
      { path: '/api/v1/account/can-i/accounts/update/bob' },
      {
        method: 'PUT',
        path: '/api/v1/account/password',
        body: { name: 'bob', currentPassword: 'password', newPassword: 'long-enough' },
      },
    ),
  });
});

test('passwords and tokens of accounts', async (t) => {
  const password = (as: string, body: object): Step => ({
    as,
    method: 'PUT',
    path: '/api/v1/account/password',
    body,
  });
  const login = (body: unknown, headers = {}): Step => ({
    method: 'POST',
    path: '/api/v1/session',
    body,
    headers,
  });
  await compareScene(t, 'account-changes', {
    config,
    secret,
    rbac,
    objects: [guestbook],
    steps: [
      login({ username: 'admin', password: 'password' }),
      login({ username: 'admin', password: 'wrong' }),
      login({ username: 'nobody', password: 'wrong' }),
      login({ username: '', password: '' }),
      login({ token: 'abc' }),
      login({ username: 'robot', password: 'password' }),
      login({ username: 'off', password: 'password' }),
      login({ username: 'x'.repeat(40), password: 'password' }),
      login('{"username": 5}'),
      login('{'),
      login('[]'),
      login(''),
      login({ username: 'alice', password: 'password' }, { 'content-type': 'text/plain' }),
      login(
        { username: 'alice', password: 'password' },
        { 'content-type': 'application/json; charset=utf-8' },
      ),
      { method: 'DELETE', path: '/api/v1/session' },
      { as: 'alice:login', method: 'DELETE', path: '/api/v1/session' },
      password('alice:login', { currentPassword: 'wrong', newPassword: 'long-enough' }),
      password('alice:login', { currentPassword: 'password', newPassword: 'short' }),
      password('alice:login', { currentPassword: 'password', newPassword: 'password' }),
      password('alice:login', { name: 'admin', currentPassword: 'password', newPassword: 'long-enough' }),
      password('alice:login', { name: 'bob', currentPassword: 'password', newPassword: 'long-enough' }),
      password('alice:login', { name: 'missing', currentPassword: 'password', newPassword: 'long-enough' }),
      password('robot', { currentPassword: 'password', newPassword: 'long-enough' }),
      password('robot', { name: 'robot', currentPassword: 'password', newPassword: 'long-enough' }),
      password('admin:login', { name: 'bob', currentPassword: 'nope', newPassword: 'long-enough' }),
      password('admin:login', { name: 'bob', currentPassword: 'password', newPassword: 'long-enough' }),
      password('admin:login', { currentPassword: 'password', newPassword: 'long-enough' }),
      { as: 'admin:login', path: '/api/v1/session/userinfo' },
      password('proj:guestbook:deployer', { currentPassword: 'password', newPassword: 'long-enough' }),
      login({ username: 'bob', password: 'long-enough' }),
      login({ username: 'admin', password: 'password' }),
      ...['alice:login', 'robot'].flatMap((as): Step[] => [
        { as, method: 'POST', path: '/api/v1/account/robot/token', body: { expiresIn: 3600, id: `t-${as}` } },
        { as, method: 'POST', path: '/api/v1/account/robot/token', body: { id: `t-${as}` } },
        { as, method: 'POST', path: '/api/v1/account/robot/token', body: { expiresIn: '-5' } },
        { as, method: 'POST', path: '/api/v1/account/bob/token', body: {} },
        { as, method: 'POST', path: '/api/v1/account/off/token', body: {} },
        { as, method: 'POST', path: '/api/v1/account/missing/token', body: {} },
        { as, path: '/api/v1/account/robot' },
        { as, method: 'DELETE', path: `/api/v1/account/robot/token/t-${as}` },
        { as, method: 'DELETE', path: '/api/v1/account/robot/token/unknown' },
        { as, method: 'DELETE', path: '/api/v1/account/bob/token/unknown' },
        { as, method: 'DELETE', path: '/api/v1/account/missing/token/unknown' },
      ]),
      { as: 'alice:login', method: 'POST', path: '/api/v1/account/bob/token', body: '' },
      { as: 'alice:login', method: 'DELETE', path: '/api/v1/account/robot/token/id-of-robot' },
      { as: 'robot', path: '/api/v1/session/userinfo' },
    ],
  });
});

test('ways to send a token', async (t) => {
  const path = '/api/v1/session/userinfo';
  const good = tokenOf('alice:login');
  const cookie = (value: string): Step => ({ path, headers: { cookie: value } });
  const authorization = (value: string): Step => ({ path, headers: { authorization: value } });
  await compareScene(t, 'tokens', {
    config,
    secret,
    rbac,
    steps: [
      authorization(`Bearer ${good}`),
      authorization(`bearer ${good}`),
      authorization(good),
      authorization('Bearer x.y.z'),
      authorization('Bearer '),
      authorization('Basic YWRtaW46cGFzc3dvcmQ='),
      authorization(`Bearer ${good}x`),
      cookie(`argocd.token=${good}`),
      cookie(`argocd.token="${good}"`),
      cookie(`a=b; argocd.token=${good}; c=d`),
      cookie(`argocd.token=2:${good.slice(0, 50)}; argocd.token-1=${good.slice(50)}`),
      cookie(`argocd.token=2:${good.slice(0, 50)}`),
      cookie(`argocd.token=x:${good}`),
      cookie('argocd.token='),
      { path, headers: { cookie: `argocd.token=${good}`, authorization: 'Bearer x.y.z' } },
      { path, headers: { 'grpc-metadata-token': good } },
      { path, headers: { token: good } },
      {
        method: 'POST',
        path: '/api/v1/account/robot/token',
        body: {},
        headers: { cookie: `argocd.token=${good}`, 'content-type': 'text/plain' },
      },
      {
        method: 'DELETE',
        path: '/api/v1/account/robot/token/x',
        headers: { cookie: `argocd.token=${good}`, 'content-type': 'application/x-www-form-urlencoded' },
      },
    ],
  });
});

test('questions about permissions', async (t) => {
  const canI = (namespace: string): Step[] =>
    asEverybody(
      ['alice:login', 'robot', 'admin:login'],
      ...[
        `logs/get/guestbook/${namespace}/web`,
        'logs/get/guestbook/other/web',
        'logs/get/guestbook/web',
        `logs/get/shop/${namespace}/web`,
        `accounts/update/guestbook/${namespace}/web`,
        'applications/rollback/guestbook/web',
        'applications/rollback/*',
        'applications/update/guestbook/web',
        'applications/update%2Fapps%2FDeployment%2Fweb%2Fx/guestbook/web',
        'applicationsets/get/guestbook/other/a/b',
        'extensions/invoke/metrics',
        'exec/create/guestbook/web',
      ].map((question) => ({ path: `/api/v1/account/can-i/${question}` })),
    );
  const scene = {
    config,
    secret,
    rbac: {
      'policy.csv': `p, alice, logs, get, guestbook/*, allow
p, alice, accounts, update, guestbook/srv-can-i/web, allow
p, alice, applications, sync, guestbook/*, allow
p, alice, applications, update/*, guestbook/*, allow
p, alice, applicationsets, get, guestbook/*, allow
p, robot, logs, get, shop/srv-can-i/*, allow
p, robot, logs, get, guestbook/other/*, allow
p, robot, applications, rollback, guestbook/*, allow`,
    },
  };
  await compareScene(t, 'can-i', { ...scene, steps: canI('srv-can-i') });
  await compareScene(t, 'can-i-rollback', {
    ...scene,
    config: { ...config, 'server.rbac.rollback.enforce.enable': 'true' },
    steps: canI('srv-can-i'),
  });
});

/** An identity provider and tokens of its users. */
async function startProvider(t: TestContext) {
  const key = createKey('one');
  const issuer: string = await serve(t, (request, response) => {
    const answers: Record<string, unknown> = {
      '/.well-known/openid-configuration': discoveryOf(issuer),
      '/keys': { keys: [publicJwk(key)] },
    };
    const answer = answers[request.url ?? ''];
    response.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer ?? {}));
  });
  const now = Math.floor(Date.now() / 1000);
  const tokenFor = (sub: string, more: object = {}): string =>
    createToken({ iss: issuer, aud: 'argocd', sub, iat: now, exp: now + 3600, ...more }, key);
  return { issuer, now, tokenFor };
}

test('users of an identity provider', async (t) => {
  const { issuer, now, tokenFor } = await startProvider(t);
  const tokens = {
    '<alice>': tokenFor('alice', { email: 'alice@example.com', groups: ['team', 'other'] }),
    '<jane>': tokenFor('jane', { groups: ['admins'] }),
    '<jane-old>': tokenFor('jane', { groups: ['admins'], iat: now - 3000 }),
    '<jane-expired>': tokenFor('jane', { groups: ['admins'], iat: now - 7200, exp: now - 3600 }),
    '<other-client>': tokenFor('jane', { groups: ['admins'], aud: 'other' }),
    '<nobody>': tokenFor('nobody'),
  };
  const password = (name?: string): Step => ({
    method: 'PUT',
    path: '/api/v1/account/password',
    body: { name, currentPassword: 'password', newPassword: 'long-enough' },
  });
  await compareScene(t, 'provider', {
    config: {
      ...config,
      'oidc.config': JSON.stringify({
        name: 'Example',
        issuer: '<issuer>',
        clientID: 'argocd',
        clientSecret: 'x',
      }),
    },
    secret,
    rbac: {
      'policy.csv': 'g, admins, role:admin\np, alice, accounts, get, alice, allow\ng, team, role:readonly',
    },
    objects: [
      {
        ...guestbook,
        spec: { roles: [{ name: 'viewer', groups: ['other'], policies: guestbook.spec.roles[0]?.policies }] },
      },
    ],
    places: { ...tokens, '<issuer>': issuer },
    steps: Object.keys(tokens).flatMap((token) =>
      [
        { path: '/api/v1/session/userinfo' },
        { path: '/api/v1/account' },
        { path: '/api/v1/projects' },
        { path: '/api/v1/clusters' },
        password(),
        password('alice'),
        password('missing'),
        { method: 'POST', path: '/api/v1/account/robot/token', body: {} },
      ].map((step) => ({ ...step, headers: { authorization: `Bearer ${token}` } })),
    ),
  });
});

test('settings for the user interface', async (t) => {
  const steps = asEverybody(
    [undefined, 'alice:login'],
    { path: '/api/v1/settings' },
    { path: '/api/v1/settings/plugins' },
  );
  await compareScene(t, 'settings', {
    config: {
      ...config,
      additionalUrls: '- https://a.example.com\n- https://b.example.com/x\n',
      'admin.enabled': 'false',
      'statusbadge.enabled': 'true',
      'statusbadge.url': 'https://badge.example.com',
      'ga.trackingid': 'UA-1',
      'ga.anonymizeusers': 'false',
      'help.chatUrl': 'https://chat.example.com',
      'help.chatText': 'Talk to us',
      'help.download.linux-amd64': 'https://download.example.com/linux',
      'help.download.darwin-arm64': '',
      'ui.cssurl': './custom.css',
      'ui.bannercontent': 'Hello <b>world</b>',
      'ui.bannerurl': 'https://banner.example.com',
      'ui.bannerpermanent': 'true',
      'ui.bannerposition': 'both',
      'ui.loginButtonText': 'Go',
      passwordPattern: '^.{10,}$',
      'application.resourceTrackingMethod': 'annotation+label',
      'application.instanceLabelKey': 'example.com/app',
      installationID: 'one',
      'exec.enabled': 'true',
      'application.sync.impersonation.enabled': 'true',
      'kustomize.buildOptions': '--enable-helm',
      'kustomize.path.v3.2.1': '/usr/local/bin/kustomize-3.2.1',
      'resource.customizations': `apps/Deployment:
  health.lua: |
    return {}
  ignoreDifferences: |
    jsonPointers: [/spec/replicas]
`,
      'resource.customizations.health.example.com_Thing': 'hs = {}\nreturn hs\n',
      'resource.customizations.ignoreDifferences.all': 'managedFieldsManagers: [kube-controller-manager]\n',
      'resource.customizations.useOpenLibs.example.com_Thing': 'true',
      'resource.customizations.actions.example.com_Thing': 'discovery.lua: return {}\ndefinitions: []\n',
      'resource.customizations.knownTypeFields.example.com_Thing': '- field: spec\n  type: core/v1/PodSpec\n',
      'oidc.config': `name: Example
issuer: https://sso.example.com
clientID: argocd
clientSecret: $oidc.secret
cliClientID: argocd-cli
requestedScopes: [openid, groups]
requestedIDTokenClaims: {groups: {essential: true, value: a, values: [b, c]}}
enablePKCEAuthentication: true
`,
    },
    secret: { ...secret, 'oidc.secret': 'hidden-value' },
    flags: ['--hydrator-enabled', '--sync-with-replace-allowed=false', '--application-namespaces', 'team-*'],
    options: {
      hydratorEnabled: true,
      syncWithReplaceAllowed: false,
      applicationNamespaces: ['team-*'],
    },
    steps,
  });
  await compareScene(t, 'settings-dex', {
    config: {
      ...config,
      'dex.config': `connectors:
- type: github
  id: github
  name: GitHub
  config: {clientID: abc, clientSecret: $dex.secret}
- type: ldap
  id: ldap
  name: Directory
`,
      'dex.authConnectorId': 'github',
    },
    secret: { ...secret, 'dex.secret': 'hidden-value' },
    steps,
  });
});
