/**
 * Compares `argocd-k8s-auth azure` with the original: which tokens it asks for, how it proves who it is, and what it
 * gets. The cases of `azure_cgo_test.go` are among them.
 *
 * `RECORD=1 node --test test/cloud/azure-logins.test.ts` runs the original again, behind a proxy that plays Azure.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  constants,
  createHash,
  createPublicKey,
  type JsonWebKey,
  verify,
  X509Certificate,
} from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, connect } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { azureLogin } from '../../src/cloud/azure-login.ts';
import type { CloudSend } from '../../src/cloud/http.ts';
import { errorMessage } from '../../src/errors.ts';
import { command, temporaryDirectory } from '../git/support.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const FIXTURE = join(import.meta.dirname, '../fixtures/cloud/azure-logins.json');
const HOSTS = [
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.chinacloudapi.cn',
  'login.example.com',
  'token.actions.example.com',
];

const home = temporaryDirectory();

/** Makes a certificate and its key in the home directory. */
function makeCertificate(name: string, hosts: readonly string[], algorithm: readonly string[]): string {
  const names = hosts.map((host) => `DNS:${host}`).join(',');
  command(home, 'openssl', [
    ...['req', '-x509', '-newkey', ...algorithm, '-nodes', '-days', '2', '-subj', `/CN=${name}`],
    ...['-keyout', `${name}.key`, '-out', `${name}.crt`, '-addext', `subjectAltName=${names}`],
  ]);
  return readFileSync(join(home, `${name}.crt`), 'utf8');
}

const RSA = ['rsa:2048'];
const EC = ['ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
const guestbook = makeCertificate('guestbook', ['guestbook.example.com'], RSA);
const other = makeCertificate('other', ['other.example.com'], RSA);
const readKey = (name: string): string => readFileSync(join(home, `${name}.key`), 'utf8');
makeCertificate('ec', ['ec.example.com'], EC);
const files: Readonly<Record<string, string>> = {
  token: 'throwaway.workload.token',
  'guestbook.pem': other + guestbook + readKey('guestbook'),
  'wrong.pem': other + readKey('guestbook'),
  'no-key.pem': guestbook,
  'ec.pem': readFileSync(join(home, 'ec.crt'), 'utf8') + readKey('ec'),
};
for (const [name, content] of Object.entries(files)) writeFileSync(join(home, name), content);

/** `$HOME` stands for the home directory. */
interface AzureCase {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  /** A text of ours that is different on purpose. */
  readonly error?: RegExp;
}

interface Outcome {
  readonly token?: unknown;
  /** Minutes until the token expires. */
  readonly expires?: number;
  readonly error?: string;
  readonly calls: readonly unknown[];
}

const APP = { AZURE_CLIENT_ID: 'client-1', AZURE_TENANT_ID: 'tenant-1' };
const POD = { ...APP, AZURE_FEDERATED_TOKEN_FILE: '$HOME/token' };
const PRINCIPAL = { ...APP, AAD_LOGIN_METHOD: 'spn', AZURE_CLIENT_SECRET: 'throwaway/secret+example' };
const CERTIFICATE = {
  ...APP,
  AAD_LOGIN_METHOD: 'spn',
  AZURE_CLIENT_CERTIFICATE_PATH: '$HOME/guestbook.pem',
};
const POP = {
  AAD_IS_POP_TOKEN_ENABLED: 'true',
  AAD_POP_TOKEN_CLAIMS: 'u=/subscriptions/1/clusters/guestbook',
};
const NOT_SUPPORTED = /^the login method \w+ is not supported, only workloadidentity, spn and msi$/;

const withClaims = (claims: string, error?: RegExp): AzureCase => ({
  name: `claims ${JSON.stringify(claims)}`,
  env: { ...PRINCIPAL, ...POP, AAD_POP_TOKEN_CLAIMS: claims },
  ...(error && { error }),
});

const CASES: readonly AzureCase[] = [
  { name: 'workload identity is the default', env: POD },
  { name: 'workload identity by name', env: { ...POD, AAD_LOGIN_METHOD: 'workloadidentity' } },
  { name: 'other server', env: { ...POD, AAD_SERVER_APPLICATION_ID: 'custom-server-id' } },
  { name: 'server with a slash', env: { ...POD, AAD_SERVER_APPLICATION_ID: 'https://aks.example.com//' } },
  { name: 'server with a scope', env: { ...POD, AAD_SERVER_APPLICATION_ID: 'api://a/.default' } },
  ...['AzureUSGovernmentCloud', 'AzureUSGovernment', 'azurechinacloud', 'AzurePublicCloud', 'Moon'].map(
    (name) => ({ name: `cloud ${name}`, env: { ...POD, AAD_ENVIRONMENT_NAME: name } }),
  ),
  {
    name: 'other authority',
    env: {
      ...POD,
      AAD_ENVIRONMENT_NAME: 'AzureChinaCloud',
      AZURE_AUTHORITY_HOST: 'https://login.example.com/',
    },
  },
  { name: 'proof of possession is not for workloads', env: { ...POD, ...POP } },
  {
    name: 'GitHub workflow',
    env: {
      ...APP,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'throwaway-github-token',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example.com/id?version=2',
    },
  },
  { name: 'secret', env: PRINCIPAL },
  {
    name: 'secret in the variables of kubelogin',
    env: {
      AAD_LOGIN_METHOD: 'spn',
      AZURE_TENANT_ID: 'tenant-1',
      AAD_SERVICE_PRINCIPAL_CLIENT_ID: 'client-2',
      AAD_SERVICE_PRINCIPAL_CLIENT_SECRET: 'throwaway-2',
    },
  },
  {
    name: 'variables of Azure win',
    env: {
      ...PRINCIPAL,
      AAD_SERVICE_PRINCIPAL_CLIENT_ID: 'client-2',
      AAD_SERVICE_PRINCIPAL_CLIENT_SECRET: 'throwaway-2',
    },
  },
  { name: 'certificate', env: CERTIFICATE },
  { name: 'certificate before the secret', env: { ...PRINCIPAL, ...CERTIFICATE } },
  { name: 'proof of possession with a secret', env: { ...PRINCIPAL, ...POP } },
  { name: 'proof of possession with a certificate', env: { ...CERTIFICATE, ...POP } },
  ...['1', 'True', 'TRUE', 'false', 'garbage', ''].map((value) => ({
    name: `proof of possession ${JSON.stringify(value)}`,
    env: { ...PRINCIPAL, ...POP, AAD_IS_POP_TOKEN_ENABLED: value },
  })),
  { name: 'claims without proof of possession', env: { ...PRINCIPAL, AAD_POP_TOKEN_CLAIMS: 'u=1' } },
  { name: 'proof of possession without claims', env: { ...PRINCIPAL, AAD_IS_POP_TOKEN_ENABLED: 'true' } },
  ...['', 'u=1,x=2', ' u = 1 ', 'x=2', 'u', 'u=', 'u=1,', '=1', 'u=a=b'].map((claims) => withClaims(claims)),
  { name: 'managed identity', env: { AAD_LOGIN_METHOD: 'msi' } },
  { name: 'managed identity with an id', env: { AAD_LOGIN_METHOD: 'msi', AZURE_CLIENT_ID: 'client-1' } },

  { name: 'no client', env: {} },
  { name: 'no tenant', env: { AZURE_CLIENT_ID: 'client-1' } },
  { name: 'no token file', env: APP },
  {
    name: 'missing token file',
    env: { ...POD, AZURE_FEDERATED_TOKEN_FILE: '$HOME/nope' },
    error: /^failed to read the federated token: open \$HOME\/nope: no such file or directory$/,
  },
  { name: 'no secret', env: { ...APP, AAD_LOGIN_METHOD: 'spn' } },
  { name: 'missing certificate', env: { ...CERTIFICATE, AZURE_CLIENT_CERTIFICATE_PATH: '$HOME/nope.pem' } },
  { name: 'wrong certificate', env: { ...CERTIFICATE, AZURE_CLIENT_CERTIFICATE_PATH: '$HOME/wrong.pem' } },
  { name: 'no key', env: { ...CERTIFICATE, AZURE_CLIENT_CERTIFICATE_PATH: '$HOME/no-key.pem' } },
  { name: 'EC key', env: { ...CERTIFICATE, AZURE_CLIENT_CERTIFICATE_PATH: '$HOME/ec.pem' } },
  { name: 'unknown method', env: { ...APP, AAD_LOGIN_METHOD: 'moon' } },
  ...['azurecli', 'azd'].map((name) => ({
    name: `method ${name}`,
    env: { ...APP, AAD_LOGIN_METHOD: name },
    error: NOT_SUPPORTED,
  })),
  {
    name: 'authority without https',
    env: { ...POD, AZURE_AUTHORITY_HOST: 'http://login.example.com/' },
    error: /^cannot use an authority host without https$/,
  },
  {
    name: 'refusal',
    env: { ...PRINCIPAL, AZURE_TENANT_ID: 'refused' },
    error: /^oauth2: "invalid_client" "AADSTS7000215: wrong secret"$/,
  },
];

const decode = (part = ''): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;

const isNow = (seconds: unknown): boolean => Math.abs(Date.now() / 1000 - Number(seconds)) < 60;

/** The token that a certificate signs, without what is different each time. Its signature must be right. */
function readAssertion(token: string): unknown {
  const [header = '', claims = '', signature = ''] = token.split('.');
  const { raw, publicKey } = new X509Certificate(guestbook);
  const { x5c, 'x5t#S256': thumbprint, ...head } = decode(header);
  const { exp, nbf, jti, ...rest } = decode(claims);
  const isRight = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    Buffer.from(signature, 'base64url'),
  );
  return {
    head,
    claims: rest,
    isRight,
    hasChain: JSON.stringify(x5c) === JSON.stringify([raw.toString('base64')]),
    hasThumbprint: thumbprint === createHash('sha256').update(raw).digest('base64'),
    seconds: Number(exp) - Number(nbf),
    isFresh: isNow(nbf),
    hasId: /^[0-9a-f-]{36}$/.test(String(jti)),
  };
}

/** A token with proof of possession, without what is different each time. Its signature must be right. */
function readPopToken(token: string): unknown {
  const parts = token.split('.');
  if (parts.length !== 3) return token;
  const [header = '', claims = '', signature = ''] = parts;
  const { kid, ...head } = decode(header);
  const { ts, nonce, cnf, ...rest } = decode(claims);
  const { jwk } = cnf as { jwk: JsonWebKey & { kid?: string } };
  const { e, n, kid: ownId, ...key } = jwk;
  const id = createHash('sha256').update(`{"e":"${e}","kty":"RSA","n":"${n}"}`).digest('base64url');
  const publicKey = createPublicKey({ key: { kty: 'RSA', e, n } as JsonWebKey, format: 'jwk' });
  const isRight = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    publicKey,
    Buffer.from(signature, 'base64url'),
  );
  return {
    ...{ head, claims: rest, key, isRight, isFresh: isNow(ts), hasId: kid === id && ownId === id },
    hasNonce: /^[0-9a-f]{32}$/.test(String(nonce)),
  };
}

function readForm(text: string): unknown {
  // The original adds its version and wishes for things that only persons get.
  const { client_info: _, scope = '', ...form } = Object.fromEntries(new URLSearchParams(text));
  const assertion = form['client_assertion'];
  const confirmation = form['req_cnf'];
  return {
    ...form,
    scope: scope.replace(/ openid offline_access profile$/, ''),
    ...(assertion?.startsWith('ey') && { client_assertion: readAssertion(assertion) }),
    ...(confirmation !== undefined && { req_cnf: { ...decode(confirmation), kid: '' } }),
  };
}

interface Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body: string;
}

/** Answers like Azure. Only requests that matter get into `calls`. */
function answer({ method, url, headers, body }: Request, calls: unknown[]): [status: number, body: unknown] {
  const { host, pathname, searchParams, origin } = new URL(url);
  // The original asks which clouds there are.
  if (pathname === '/common/discovery/instance') {
    const tenant = new URL(searchParams.get('authorization_endpoint') ?? '');
    const aliases = [tenant.host];
    const metadata = [{ preferred_network: tenant.host, preferred_cache: tenant.host, aliases }];
    const discovery = `https://${tenant.host}/${tenant.pathname.split('/')[1]}/v2.0/.well-known/openid-configuration`;
    return [200, { tenant_discovery_endpoint: discovery, metadata }];
  }
  const tenant = `https://${host}/${pathname.split('/')[1]}`;
  if (pathname.endsWith('/openid-configuration')) {
    return [
      200,
      {
        token_endpoint: `${tenant}/oauth2/v2.0/token`,
        authorization_endpoint: `${tenant}/oauth2/v2.0/authorize`,
        issuer: `${tenant}/v2.0`,
      },
    ];
  }
  const known = ['authorization', 'metadata'].filter((name) => headers[name]);
  const login = Object.fromEntries(known.map((name) => [name, headers[name]]));
  // The original sorts the query.
  const query = Object.fromEntries(searchParams);
  calls.push({ method, url: origin + pathname, query, ...login, form: readForm(body) });
  if (host === 'token.actions.example.com') return [200, { value: 'throwaway.github.token' }];
  if (pathname.startsWith('/refused/'))
    return [401, { error: 'invalid_client', error_description: 'AADSTS7000215: wrong secret' }];
  const token = { access_token: 'throwaway-access-token', token_type: 'Bearer' };
  if (host === '169.254.169.254') {
    const expires = Math.floor(Date.now() / 1000) + 86_399;
    return [200, { ...token, expires_in: '86399', expires_on: String(expires), resource: 'r' }];
  }
  return [200, { ...token, expires_in: 3599, ext_expires_in: 3599 }];
}

/** A proxy that is all servers of Azure. */
async function startAzure(calls: () => unknown[]) {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    const { method = '', url: path = '', headers } = request;
    const url = path.startsWith('/') ? `https://${headers.host}${path}` : path;
    const [status, content] = answer({ method, url, headers, body }, calls());
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(content));
  };
  const cert = makeCertificate('azure', HOSTS, EC);
  const tls = createTlsServer({ cert, key: readKey('azure') }, handle).listen(0, '127.0.0.1');
  const proxy = createServer(handle).listen(0, '127.0.0.1');
  await Promise.all([once(tls, 'listening'), once(proxy, 'listening')]);
  proxy.on('connect', (_request, client) => {
    const { port } = tls.address() as AddressInfo;
    const server = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      server.pipe(client).pipe(server);
    });
    for (const socket of [client, server]) socket.on('error', () => socket.destroy());
  });
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const close = (): void => {
    for (const server of [tls, proxy]) server.close().closeAllConnections();
  };
  return { url, close };
}

const environmentOf = ({ env }: AzureCase): Record<string, string> => {
  const variables = Object.entries({ PATH: '/nonexistent', HOME: home, ...env });
  return Object.fromEntries(variables.map(([name, value]) => [name, value.replaceAll('$HOME', home)]));
};

const minutesUntil = (time: number): number => Math.round((time - Date.now()) / 60_000);

async function askOriginal(testCase: AzureCase, calls: unknown[], proxy: string): Promise<Outcome> {
  const env = {
    ...environmentOf(testCase),
    ...{ HTTPS_PROXY: proxy, HTTP_PROXY: proxy, SSL_CERT_FILE: join(home, 'azure.crt') },
    ARGOCD_BINARY_NAME: 'argocd-k8s-auth',
  };
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
    execFile(ORIGINAL, ['azure'], { env, timeout: 40_000 }, (_, out, err) =>
      resolve({ stdout: out, stderr: err }),
    );
  });
  if (stdout === '') {
    const { msg } = JSON.parse(stderr) as { msg: string };
    return { error: msg.replaceAll(home, '$HOME'), calls };
  }
  const { status } = JSON.parse(stdout) as { status: { token: string; expirationTimestamp: string } };
  const expires = minutesUntil(Date.parse(status.expirationTimestamp));
  return { token: readPopToken(status.token), expires, calls };
}

async function askOurs(testCase: AzureCase): Promise<Outcome> {
  const calls: unknown[] = [];
  const send: CloudSend = async ({ method = 'GET', url, headers = {}, body = '' }) => {
    const [status, content] = answer({ method, url, headers, body: String(body) }, calls);
    return { status, statusText: String(status), headers: {}, text: JSON.stringify(content) };
  };
  try {
    const { token, expiresAt } = await azureLogin({ env: environmentOf(testCase), send, signal: undefined });
    return { token: readPopToken(token), expires: minutesUntil(expiresAt), calls };
  } catch (error) {
    return { error: errorMessage(error).replaceAll(home, '$HOME'), calls };
  }
}

const recorded: Record<string, Outcome> = {};
if (process.env.RECORD) {
  let calls: unknown[] = [];
  const azure = await startAzure(() => calls);
  after(azure.close);
  for (const testCase of CASES) {
    calls = [];
    recorded[testCase.name] = await askOriginal(testCase, calls, azure.url);
  }
  writeFileSync(FIXTURE, `${JSON.stringify(recorded, undefined, 1)}\n`);
} else {
  Object.assign(recorded, JSON.parse(readFileSync(FIXTURE, 'utf8')));
}

describe('the login of Azure', () => {
  for (const testCase of CASES) {
    it(testCase.name, async () => {
      const original = recorded[testCase.name];
      assert.ok(original, 'the original has not been recorded with this case: run the test with RECORD=1');
      const ours = JSON.parse(JSON.stringify(await askOurs(testCase))) as Outcome;
      if (testCase.error) {
        assert.ok(original.error);
        assert.match(ours.error ?? '', testCase.error);
      } else assert.deepEqual(ours, original);
    });
  }
});
