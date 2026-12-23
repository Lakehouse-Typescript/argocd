import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Answers, Failure, type Page, type PageAnswer } from './support/scripted-server.ts';

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Nobody checks the signature here. */
const token = (claims: object): string =>
  `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2lnbmF0dXJl`;
const claims = { iss: 'https://sso.example.com', sub: 'x1', email: 'dev@example.com' };
const idToken = token({ ...claims, exp: 4_000_000_000 });
const oldToken = token({ ...claims, exp: 1_600_000_000 });

const json = (value: object, status = 200): Page => ({
  status,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(value),
});

interface ProviderOptions {
  /** Path of the issuer. */
  readonly path?: string;
  readonly scheme?: string;
  readonly document?: object;
  /** What the login page sends back to the client besides the state. */
  readonly reply?: Readonly<Record<string, string>>;
  readonly tokens?: Page;
}

/** An identity provider whose users are always logged in. It checks the proof of PKCE. */
function provider(options: ProviderOptions = {}): Readonly<Record<string, PageAnswer>> {
  const { path = '/sso', scheme = 'http', document = {}, reply = { code: 'the-code' } } = options;
  const tokens = options.tokens ?? json({ access_token: 'a', id_token: idToken, refresh_token: 'refresh' });
  let challenge = '';
  return {
    [`${path}/.well-known/openid-configuration`]: json({
      issuer: `${scheme}://{server}${path}`,
      authorization_endpoint: `${scheme}://{server}${path}/auth`,
      token_endpoint: `${scheme}://{server}${path}/token`,
      jwks_uri: `${scheme}://{server}${path}/keys`,
      response_types_supported: ['code'],
      scopes_supported: ['openid', 'offline_access'],
      ...document,
    }),
    [`${path}/auth`]: ({ searchParams }) => {
      challenge = searchParams.get('code_challenge') ?? '';
      const query = new URLSearchParams({ state: searchParams.get('state') ?? '', ...reply });
      return { status: 302, headers: { Location: `${searchParams.get('redirect_uri')}?${query}` } };
    },
    [`${path}/token`]: (_url, body) => {
      const form = new URLSearchParams(body);
      const proof = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      const isProven = form.get('grant_type') === 'refresh_token' || proof === challenge;
      return isProven ? tokens : json({ error: 'invalid_grant', error_description: 'wrong proof' }, 400);
    },
  };
}

/** Opens the pages and writes the last one to a file. The original starts it before it listens. */
const BROWSER = `#!/bin/sh
curl --silent --insecure --location --retry 9 --retry-delay 1 --retry-connrefused "$1" > part.txt
mv part.txt browser.txt
`;

type Settings = Readonly<Record<string, unknown>>;
const oidc = (more: Settings = {}, scheme = 'http'): Answers => ({
  'SettingsService/Get': (_request, _call, address) => ({
    url: `${scheme}://${address}`,
    oidcConfig: { name: 'SSO', issuer: `${scheme}://${address}/sso`, clientID: 'argocd', ...more },
  }),
  'AccountService/ListAccounts': { items: [] },
});
const dex = (more: Settings = {}): Answers => ({
  'SettingsService/Get': (_request, _call, address) => ({
    url: `http://${address}`,
    dexConfig: { connectors: [{ name: 'GitHub', type: 'github' }], ...more },
  }),
});

const cases: Record<string, Case> = {};
/** The tests of one file run at the same time as others, but every login has a port of its own. */
let port = 28_400;
function login(title: string, more: Partial<Case>, flags: readonly string[] = []): void {
  port++;
  cases[title] = {
    args: ['login', '{server}', '--sso', '--plaintext', '--sso-port', String(port), ...flags],
    config: null,
    programs: { 'bin/xdg-open': BROWSER },
    answers: oidc(),
    pages: provider(),
    ...more,
  };
}

login('code flow', { outputs: ['browser.txt'] });
login('without refresh token', {
  pages: provider({ tokens: json({ access_token: 'a', id_token: idToken }) }),
});
login('client for the CLI, scopes and claims', {
  editLog: (text) => text.replace(/^.*RequestedClaims.*\n/gm, ''),
  answers: oidc({
    cliClientID: 'cli',
    scopes: ['openid', 'email'],
    idTokenClaims: { groups: { essential: true, value: 'a', values: ['b', 'c'] } },
  }),
  pages: provider({ document: { scopes_supported: ['openid'] } }),
});
login('no supported scopes', { pages: provider({ document: { scopes_supported: null } }) });
login('Dex', { answers: dex(), pages: provider({ path: '/api/dex' }) });
login('Dex with a connector', {
  answers: dex({ dexAuthConnectorID: 'github' }),
  pages: provider({ path: '/api/dex' }),
});
login('Dex without connectors', { answers: dex({ connectors: [] }) });
login('implicit flow', {
  pages: provider({ document: { response_types_supported: ['id_token'] }, reply: { id_token: idToken } }),
});
login('refused', { pages: provider({ reply: { error: 'access_denied', error_description: '<b>no</b>' } }) });
login('wrong state', { pages: provider({ reply: { state: 'other', code: 'x' } }) });
login('no code', {
  // Ours shows only the names of what came.
  editLog: (text) => text.replace(/map.*\]\]|request: state/, '…').replace('request: …', '…'),
  pages: provider({ reply: {} }),
});
login('refused code', { pages: provider({ tokens: json({ error: 'invalid_grant' }, 400) }) });
login('broken token answer', { pages: provider({ tokens: { status: 500, body: 'oops' } }) });
login('no ID token', { pages: provider({ tokens: json({ access_token: 'a' }) }) });
login('no access token', { pages: provider({ tokens: json({ id_token: idToken }) }) });
login('other issuer', { pages: provider({ document: { issuer: 'https://other.example.com' } }) });
login('no provider', { pages: {}, answers: oidc({ issuer: '' }) });
login('provider with an error', {
  pages: { '/sso/.well-known/openid-configuration': { status: 500, body: 'oops' } },
});
login('with a name', {}, ['--name', 'mine']);
login('over TLS', {
  hasTls: true,
  answers: oidc({}, 'https'),
  pages: provider({ scheme: 'https' }),
  args: ['login', '{server}', '--sso', '--insecure', '--sso-port', '28400'],
});

const configWith = (authToken: string, refreshToken: string): string => `contexts:
- name: test
  server: '{server}'
  user: test
current-context: test
servers:
- plain-text: true
  server: '{server}'
users:
- auth-token: ${authToken}
  name: test
  refresh-token: ${refreshToken}
`;
login('relogin', { args: ['relogin', '--sso-port', '28399'], config: configWith(oldToken, 'old') });
const refresh = (title: string, args: string, more: Partial<Case> = {}): void => {
  const item = {
    args: args.split(' '),
    config: configWith(oldToken, 'old'),
    answers: oidc(),
    pages: provider(),
  };
  cases[`refresh: ${title}`] = { ...item, ...more };
};
refresh('old token', 'account list');
refresh('current token', 'account list', { config: configWith(idToken, 'old') });
refresh('no refresh token', 'account list', { config: configWith(oldToken, "''") });
refresh('show the token', 'account session-token');
refresh('show the token as JSON', 'account session-token -o json');
refresh('Dex', 'account list', {
  answers: { ...oidc(), ...dex() },
  pages: provider({ path: '/api/dex' }),
});
const invalid = json({ error: 'invalid_grant', error_description: 'Invalid refresh_token' }, 400);
refresh('refused', 'account list', { pages: provider({ tokens: invalid }) });
refresh('refused for the token', 'account session-token', { pages: provider({ tokens: invalid }) });
refresh('no settings', 'account list', {
  answers: { 'SettingsService/Get': new Failure('Unavailable', 'no') },
});

const { error } = spawnSync('curl', ['--version']);
compareWithOriginal('sso', cases, { skip: error !== undefined && 'curl is not installed' });
