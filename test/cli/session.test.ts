import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { type Answers, Failure } from './support/scripted-server.ts';
import { answers } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (args: readonly string[], more: Partial<Case> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = { args, answers: sessionAnswers, ...more };
};
const line = (text: string, more?: Partial<Case>): void => add(text.split(' '), more);

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Nobody checks the signature here. */
const token = (claims: object): string =>
  `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2lnbmF0dXJl`;
const FUTURE = 4_000_000_000;
const localToken = token({ iss: 'argocd', sub: 'admin:login', iat: 1_700_000_000, exp: FUTURE, jti: 'one' });
const ssoToken = token({ iss: 'https://sso.example.com', sub: 'x1', email: 'dev@example.com', exp: FUTURE });

const accounts = [
  {
    name: 'admin',
    enabled: true,
    capabilities: ['login'],
    tokens: [],
  },
  {
    name: 'ci',
    enabled: false,
    capabilities: ['apiKey', 'login'],
    tokens: [
      { id: 'deploy', issuedAt: 1_700_000_000, expiresAt: 1_800_000_000 },
      { id: 'read', issuedAt: 1_700_000_000 },
    ],
  },
];
const sessionAnswers: Answers = {
  ...answers,
  'SessionService/Create': ({ password }) =>
    password === 'secret'
      ? { token: localToken }
      : new Failure('Unauthenticated', 'Invalid username or password'),
  'SessionService/GetUserInfo': {
    loggedIn: true,
    username: 'admin',
    iss: 'argocd',
    groups: ['example:web', 'example:ops'],
  },
  'AccountService/ListAccounts': { items: accounts },
  'AccountService/GetAccount': ({ name }) =>
    accounts.find((account) => account.name === name) ??
    new Failure('NotFound', `account '${name}' does not exist`),
  'AccountService/CanI': ({ action }) => ({ value: action === 'get' ? 'yes' : 'no' }),
  'AccountService/UpdatePassword': ({ currentPassword }) =>
    currentPassword === 'secret' ? {} : new Failure('InvalidArgument', 'current password does not match'),
  'AccountService/CreateToken': { token: 'new-token' },
  'AccountService/DeleteToken': {},
};

const configWith = (authToken: string, more = ''): string => `contexts:
- name: test
  server: '{server}'
  user: test
- name: other
  server: other.example.com
  user: other
- name: nested/path
  server: nested.example.com
  user: other
current-context: test
servers:
- plain-text: true
  server: '{server}'
- grpc-web: true
  grpc-web-root-path: /argo
  insecure: true
  server: other.example.com
- server: nested.example.com
users:
- auth-token: ${authToken}
  name: test
- auth-token: other-token
  name: other
${more}`;
const config = configWith(localToken);

const previous = { outputs: ['.config/argocd/.prev-ctx'] };
for (const command of ['context', 'ctx'])
  for (const text of [
    '',
    'other',
    'test',
    'none',
    '-',
    'nested/path',
    '--delete',
    'other --delete',
    'test --delete',
    'none --delete',
    'other test',
  ])
    line(`${command} ${text}`.trim(), { config, ...previous });
line('context -', { config, ...previous, files: { '.config/argocd/.prev-ctx': 'other' } });
line('context -', { config, ...previous, files: { '.config/argocd/.prev-ctx': 'gone' } });
line('context test --delete', previous);
line('context', { config: null });
line('context x --delete', { config: null });
line('context', { config: 'contexts: [' });
for (const value of ['5', '1.5', 'true', '[a]', '{a: b}', 'null', '"x"', '123456789012345678901'])
  for (const place of [
    '…',
    'current-context: …',
    'contexts: …',
    'contexts: [{}, …]',
    'servers: [{server: …}]',
    'servers: [{insecure: …}, {server: …}]',
    'prompts-enabled: …',
    'users: [{auth-token: …}]',
  ])
    cases[`configuration ${place} with ${value}`] = {
      args: ['configure', '--prompts-enabled'],
      config: place.replaceAll('…', value),
    };
line('context', { config: '' });
line('context --config {home}/other', { files: { other: config } });
line('context --config {home}/none');
line('context other --argocd-context test', { config });

for (const text of [
  '',
  '--prompts-enabled',
  '--prompts-enabled=true',
  '--prompts-enabled=false',
  '--prompts-enabled=x',
  'a b',
])
  for (const more of ['', 'prompts-enabled: true\n'])
    line(`configure ${text}`.trim(), { config: configWith(localToken, more) });
line('configure --prompts-enabled', { config: null });

const inputs = ['', 'y\n', 'n\n'];
for (const text of [
  '',
  'a b',
  '{server} --username admin --password secret',
  '{server} --username admin --password wrong --plaintext',
  '{server} --username admin --password secret --plaintext',
  '{server} --username admin --password secret --plaintext --name mine',
  '{server} --username admin --password secret --plaintext --skip-test-tls',
  '{server} --username admin --password secret --plaintext --grpc-web',
  '{server} --username admin --password secret --plaintext --grpc-web-root-path /argo/cd/',
  '{server} --username admin --password secret --plaintext --insecure',
  '{server} --username admin --plaintext',
  '{server} --plaintext',
  '{server} --plaintext --sso',
  '{server} --client-crt a --username admin --password secret --plaintext',
  '{server} --core',
  '--core --name core',
])
  for (const input of text.includes('--password secret --plaintext') ? [''] : inputs)
    line(`login ${text}`.trim(), { input });
line('login {server} --username admin --password secret --plaintext', { config: null });
line('login {server} --username admin --password secret --plaintext', { config });
line('login {server}/argo --username admin --password secret --plaintext', {
  config: null,
  editLog: (text) => text.replace(/tcp\/\d+/, 'tcp/…'),
});
for (const flags of ['', '--insecure', '--plaintext', '--insecure --grpc-web'])
  for (const input of flags === '--plaintext' ? ['n\n'] : inputs)
    line(`login {server} --username admin --password secret ${flags}`.trim(), {
      input,
      hasTls: true,
      config: null,
    });

const [crt, key] = ['client.crt', 'client.key'].map((name) =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cli', name), 'utf8'),
) as [string, string];
const files = { 'client.crt': crt, 'client.key': key, 'sub/client.crt': crt, broken: 'broken' };
/** An earlier login at the server, with certificates in the configuration. */
const certified = (lines: string): string => `contexts:
- name: test
  server: '{server}'
  user: test
current-context: test
servers:
- server: '{server}'
  insecure: true
${lines}
users:
- name: test
`;
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const certificates = {
  none: '',
  files: '  client-certificate: {home}/client.crt\n  client-certificate-key: {home}/client.key',
  data: `  client-certificate-data: ${base64(crt)}\n  client-certificate-key-data: ${base64(key)}`,
  authority: `  certificate-authority-data: ${base64(crt)}`,
  'missing files': '  client-certificate: {home}/none.crt\n  client-certificate-key: {home}/none.key',
  'broken data': '  client-certificate-data: x\n  client-certificate-key-data: y',
  'only a certificate': '  client-certificate: {home}/client.crt',
};
for (const [name, lines] of Object.entries(certificates))
  for (const flags of [
    '',
    '--client-crt client.crt --client-crt-key client.key',
    '--client-crt sub/../client.crt --client-crt-key {home}/client.key',
    '--client-crt client.crt',
    '--client-crt-key client.key',
    '--client-crt none --client-crt-key none',
    '--client-crt broken --client-crt-key client.key',
  ]) {
    const more = { hasTls: true, files, config: certified(lines) };
    const login = `login {server} --insecure --username admin --password secret ${flags}`.trim();
    cases[`${login} with ${name}`] = { args: login.split(' '), answers: sessionAnswers, ...more };
    const list = `account list ${flags}`.trim();
    cases[`${list} with ${name}`] = { args: list.split(' '), answers: sessionAnswers, ...more };
  }
for (const flags of ['--server-crt client.crt', '--server-crt none', '--server-crt broken'])
  line(`account list ${flags}`, { hasTls: true, files, config: certified('') });

/** Those of the original's own tests. */
const people = {
  email: { iss: 'qux', sub: 'foo', email: 'firstname.lastname@example.com', groups: ['baz'] },
  name: { iss: 'qux', sub: 'foo', name: 'Firstname Lastname', groups: ['baz'] },
  sub: { iss: 'qux', sub: 'foo', groups: ['baz'] },
  federated: { iss: 'qux', sub: 'foo', federated_claims: { connector_id: 'dex', user_id: 'ldap-123' } },
  nobody: { iss: 'qux' },
  number: { iss: 'argocd', sub: 5, email: 6 },
};
for (const [title, claims] of Object.entries(people)) {
  const given = token(claims);
  const more = { ...sessionAnswers, 'SessionService/Create': { token: given } };
  cases[`login as ${title}`] = {
    args: 'login {server} --username x --password y --plaintext'.split(' '),
    answers: more,
  };
  cases[`relogin as ${title}`] = {
    args: 'relogin --password y'.split(' '),
    config: configWith(token({ ...claims, iss: 'argocd' })),
    answers: more,
  };
}
for (const given of ['', 'broken', 'a.b.c', `x.${encode({})}.y`]) {
  cases[`login with the token '${given}'`] = {
    args: 'login {server} --username x --password y --plaintext'.split(' '),
    answers: { ...sessionAnswers, 'SessionService/Create': { token: given } },
  };
  cases[`session-token of '${given}'`] = {
    args: ['account', 'session-token'],
    config: configWith(`'${given}'`),
    answers: sessionAnswers,
  };
}

const page = (status: number): Partial<Case> => ({ pages: { '/auth/logout': { status } } });
for (const text of [
  '',
  'test',
  'none',
  'other',
  '{server}',
  '{server} --plaintext',
  '{server} --plaintext --insecure',
])
  for (const input of ['', 'y\n']) line(`logout ${text}`.trim(), { config, input, ...page(200) });
const byAddress = configWith(localToken)
  .replaceAll('name: test', "name: '{server}'")
  .replaceAll('user: test', "user: '{server}'");
for (const status of [200, 303, 401, 500])
  line('logout {server} --plaintext', { config: byAddress, ...page(status) });
for (const input of ['y\n', 'n\n']) {
  line('logout {server} --plaintext --prompts-enabled', { config: byAddress, input, ...page(200) });
  line('logout {server}', { config: byAddress, input, ...page(200) });
}
line('logout {server} --insecure', { config: byAddress, hasTls: true, ...page(200) });
line('logout {server}', { config: null, input: 'y\n' });

for (const text of [
  '',
  '--password secret',
  '--password wrong',
  'x',
  '--argocd-context other',
  '--argocd-context none',
])
  for (const input of ['', 'secret\n']) line(`relogin ${text}`.trim(), { config, input });
line('relogin --password secret', { config: null });
line('relogin --password secret', { config: configWith('broken') });
line('relogin', { config: configWith(ssoToken) });

for (const text of [
  '',
  'list',
  'list -o json',
  'list -o yaml',
  'list -o name',
  'list -o x',
  'get',
  'get --account ci',
  'get --account ci -o json',
  'get --account ci -o yaml',
  'get --account ci -o x',
  'get --account none',
  'get-user-info',
  'get-user-info -o json',
  'get-user-info -o yaml',
  'get-user-info -o x',
  'can-i',
  'can-i get applications *',
  'can-i sync applications default/x',
  'can-i sync none *',
  'can-i none applications *',
  'can-i get applications',
  'update-password --current-password secret --new-password new-secret',
  'update-password --current-password wrong --new-password new-secret',
  'update-password --account ci --current-password secret --new-password new-secret',
  'update-password --account ci --new-password new-secret',
  'generate-token',
  'generate-token --account ci',
  'generate-token -a ci -e 24h --id mine',
  'generate-token -a ci -e x',
  'delete-token',
  'delete-token --account ci',
  'delete-token --account ci deploy',
  'delete-token deploy',
  'bcrypt',
  'session-token',
  'session-token --argocd-context other',
  'session-token --argocd-context none',
])
  line(`account ${text}`.trim(), { config });
for (const [text, input] of [
  ['update-password', 'secret\nnew-secret\nnew-secret\n'],
  ['update-password --current-password secret', 'a\na\n'],
  ['update-password --current-password secret', 'a\nb\n'],
  ['delete-token --account ci deploy --prompts-enabled', 'y\n'],
  ['delete-token --account ci deploy --prompts-enabled', 'n\n'],
] as const)
  line(`account ${text}`, { config, input });
line('account update-password --current-password secret --new-password x', { config: configWith(ssoToken) });
line('account get-user-info', { config, answers: { ...answers, 'SessionService/GetUserInfo': {} } });
line('account list', { config, answers: { ...answers, 'AccountService/ListAccounts': {} } });
line('account session-token', { config: null });

/** The versions of the programs are different. */
const withoutVersion = (text: string): string =>
  text
    .replace(/^argocd: .*(\n {2}\w+: .*)*/m, 'argocd: …')
    .replace(/"client": \{[^}]*\}/, '"client": …')
    .replace(/^client:(\n {2}\w+: .*)*/m, 'client: …');
const server = {
  Version: 'v3.6.7+abc',
  BuildDate: '2024-01-01T00:00:00Z',
  GitCommit: 'abcdef',
  GitTag: 'v3.6.7',
  GitTreeState: 'clean',
  GoVersion: 'go1.25',
  Compiler: 'gc',
  Platform: 'linux/arm64',
  KustomizeVersion: 'v5.8.1',
  HelmVersion: 'v4.1.0',
  KubectlVersion: 'v0.34.0',
  JsonnetVersion: 'v0.21.0',
  ExtraBuildInfo: 'more',
};
for (const text of [
  '',
  '-o wide',
  '-o json',
  '-o yaml',
  '-o short',
  '-o x',
  '--short',
  '--short -o json',
  '--short -o yaml',
  '--client',
  '--client --short',
  '--client -o json',
  '--client -o yaml',
  '--client -o short',
  'x',
])
  for (const answer of [server, { Version: 'v2.0.0' }])
    line(`version ${text}`.trim(), { edit: withoutVersion, answers: { 'VersionService/Version': answer } });
line('version', {
  edit: withoutVersion,
  answers: { 'VersionService/Version': new Failure('Unavailable', 'no') },
});
line('version', { edit: withoutVersion, config: null });
line('version --client', { edit: withoutVersion, config: null });

const GLOBAL: Pool = {
  'auth-token': ['flag-token'],
  'argocd-context': ['test', 'none'],
  header: ['broken'],
  'http-retry-max': ['0', '2', 'x'],
  loglevel: ['debug', 'warn', 'x', ''],
  logformat: ['json', 'text', 'x', ''],
  plaintext: [true, 'false'],
  server: ['{server}'],
  config: ['{home}/none', '{home}/.config/argocd/config'],
  'grpc-web': [true],
  'grpc-web-root-path': ['', '/x'],
};
const ENVIRONMENTS: readonly Record<string, string>[] = [
  {},
  {},
  { ARGOCD_AUTH_TOKEN: 'env-token' },
  { ARGOCD_SERVER: '{server}' },
  { ARGOCD_SERVER: 'other.example.com', ARGOCD_OPTS: '--server {server}' },
  { ARGOCD_OPTS: '--plaintext --grpc-web' },
  { ARGOCD_OPTS: "--grpc-web --auth-token 'opts-token' --header 'x: y'" },
  { ARGOCD_OPTS: "--auth-token 'open" },
  { ARGOCD_OPTS: 'words --loglevel=debug --argocd-context none' },
  { ARGOCD_CONFIG_DIR: '{home}/elsewhere' },
  { XDG_CONFIG_HOME: '{home}/xdg' },
];
for (const server of ['https://{server}', 'other.example.com:x', '{server}:1', 'other.example.com:70000'])
  add(['account', 'list', '--server', server]);
for (const header of ['a: b', 'a:b,c: d', 'x: ', 'a:b:c', 'a: b:c:d'])
  add(['account', 'list', '--grpc-web', '--header', header]);
for (let i = 0; i < 80; i++)
  add(['account', random.pick(['list', 'get-user-info']), ...randomFlags(random, GLOBAL, 4)], {
    config: random.pick([config, config, null]),
    env: random.pick(ENVIRONMENTS),
    // Our help does not show secrets.
    edit: (text) => text.replace(/ \(default ("(opts|env)-token"|\[x: y\])\)$/gm, ''),
    editLog: (text) =>
      text
        .replace(/^.*level=(debug|info).*\n|^\{.*"level":"(debug|info)".*\n/gm, '')
        // With gRPC-Web, an error of the connection has other words.
        .replace(/rpc error: code = (Unknown|Unavailable) desc = .*EOF(\\")?/, 'EOF')
        // The library for retries of the original.
        .replace(/^.*\[DEBUG\] (POST|GET) .*\n/gm, ''),
  });

compareWithOriginal('session', cases);
