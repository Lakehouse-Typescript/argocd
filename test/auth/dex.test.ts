/** The configuration for the bundled Dex and the way for browsers to it. */
import assert from 'node:assert/strict';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createDexProxy, type DexConnection, dexClientOptions } from '../../src/auth/dex.ts';
import { generateDexConfig } from '../../src/auth/dex-config.ts';
import { createSender } from '../../src/auth/http-client.ts';
import { ArgoError, errorMessage } from '../../src/errors.ts';
import type { JsonObject } from '../../src/json/index.ts';
import { createLogger } from '../../src/log.ts';
import { generateSelfSigned } from '../../src/settings/key-pair.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { FakeSource, objectsOf, type World } from '../settings/fake-source.ts';
import { Random, SEED } from '../support/conformance.ts';
import { recorded } from './auth-world.ts';

const random = new Random(SEED);

/** Sections of `dex.config`; those with the same name exclude each other. */
const SECTIONS: string[][] = [
  [
    'storage:\n  type: kubernetes\n  config:\n    inCluster: true\n',
    'storage:\n  config:\n    inCluster: true\n',
    'storage:\n  type: postgres\n  config:\n    host: localhost\n    port: 5432\n    password: $dex.github.clientSecret\n    ssl: {mode: verify-ca, caFile: /etc/dex/postgres.ca}\n',
    'storage: 5\n',
    'storage: null\n',
    'storage: {type: 5}\n',
  ],
  [
    'logger:\n  level: debug\n',
    'logger:\n  format: json\n  other: x\n',
    'logger: {level: null}\n',
    'logger: text\n',
  ],
  [
    'web:\n  tlsMinVersion: "1.3"\n',
    'web:\n  tlsMinVersion: 5\n  tlsCiphers: [A, $dex.github.clientSecret]\n',
    'web:\n  tlsCiphers: A\n  tlsCurvePreferences: [X25519]\n',
    'web:\n  tlsMinVersion: ""\n  tlsCiphers: []\n  https: 0.0.0.0:1\n  headers: {a: b}\n',
    'web: []\n',
  ],
  [
    'oauth2:\n  passwordConnector: ldap\n',
    'oauth2:\n  skipApprovalScreen: false\n',
    'oauth2:\n  skipApprovalScreen: "no"\n',
    'oauth2: x\n',
  ],
  [
    'staticClients:\n- id: argo-workflow\n  name: Argo Workflow\n  redirectURIs: [https://argo/oauth2/callback]\n  secret: $dex.acme.clientSecret\n',
    'staticClients: []\n',
    'staticClients: x\n',
  ],
  [
    'issuer: https://other.example.com\n',
    'grpc: {addr: "x"}\n',
    'telemetry: {}\n',
    'expiry: {idTokens: 5m}\n',
  ],
  ['enablePasswordDB: true\nstaticPasswords:\n- email: a@example.com\n  hash: "$2a$10$abc"\n'],
];

const CONNECTORS = [
  '- type: github\n  id: github\n  name: GitHub\n  config:\n    clientID: aabb\n    clientSecret: $dex.github.clientSecret\n    orgs:\n    - name: your-github-org\n',
  '- type: github\n  id: acme-github\n  config:\n    hostName: github.acme.example.com\n    clientSecret: $dex.acme.clientSecret\n    redirectURI: https://x\n',
  '- type: oidc\n  config:\n    issuer: $$missing\n    text: a$dex.acme.clientSecret\n    list: [$dex.acme.clientSecret, $other, 5, null, true, 1.50]\n    big: 12345678901\n',
  '- type: ldap\n  config:\n    host: ldap.example.com:636\n    bindPW: $dex.dollar\n    password: "a$b"\n',
  '- type: mockCallback\n  id: mock\n  name: Example\n',
  '- type: mock\n  config: x\n',
  '- type: saml\n',
  '- type: saml\n  config: null\n',
  '- type: saml\n  config: {}\n',
  '- id: x\n',
  '- x\n',
];

const URLS = [
  'https://argocd.example.com',
  'https://argocd.example.com/base/',
  'http://localhost:4000',
  ':://localhost/foo/bar',
  'argocd.example.com',
  '',
];

function randomDexWorld(): World {
  const sections = SECTIONS.filter(() => random.chance(0.3)).map((choices) => random.pick(choices));
  const connectors = Array.from({ length: 1 + Math.floor(random.next() * 3) }, () => random.pick(CONNECTORS));
  const usual = `connectors:\n${connectors.join('')}`;
  const list = random.chance(0.9)
    ? usual
    : random.pick(['', 'connectors: x\n', 'connectors: []\n', 'connectors:\n']);
  const text = random.chance(0.95)
    ? sections.join('') + list
    : random.pick(['', 'a: b: c', '- x', 'x', 'null']);
  return {
    Data: {
      url: random.chance(0.8) ? (URLS[0] ?? '') : random.pick(URLS),
      'dex.config': text,
      ...(random.chance(0.2) && {
        additionalUrls: random.pick([
          '- https://two.example.com\n- https://three.example.com/cd/\n',
          '- x\n',
          'x\n',
        ]),
      }),
    },
    Secret: {
      'server.secretkey': 'a key for tests',
      'dex.github.clientSecret': 'foobar',
      'dex.acme.clientSecret': 'barfoo',
      'dex.dollar': 'pa$$word$',
    },
  };
}

test('the configuration for Dex is that of the original', async () => {
  const cases = await recorded('dex-config', 'dexConfig', () =>
    Array.from({ length: 600 }, () => ({ World: randomDexWorld(), DisableTLS: random.chance(0.3) })),
  );
  for (const { input, answer } of cases) {
    const manager = await SettingsManager.open(new FakeSource(objectsOf(input.World)));
    try {
      let ours: unknown;
      try {
        const text = generateDexConfig(manager.getSettings(), { disableTls: input.DisableTLS, env: {} });
        ours = text === undefined ? '' : parseYaml(text);
      } catch (error) {
        if (!(error instanceof ArgoError)) throw error;
        ours = withoutDetails(error.message);
      }
      // The original panics when a connector is no object.
      const { error } = answer;
      const theirs = error === undefined ? parseYaml(String(answer.result)) : withoutDetails(error);
      assert.deepEqual(ours ?? '', theirs ?? '', JSON.stringify(input));
    } finally {
      await manager.close();
    }
  }
});

/** The parsers have their own words. */
const withoutDetails = (message: string): string =>
  message
    .replace(/(failed to (?:unmarshal|infer)[^:]*: ).*/s, '$1')
    .replace(/^PANIC.*|^panic.*/s, 'malformed Dex configuration found');

test('the log level and variables of the environment', async () => {
  const world: World = {
    Data: { url: 'https://argocd.example.com', 'dex.config': `connectors:\n${CONNECTORS[3] ?? ''}` },
    Secret: { 'server.secretkey': 'a key for tests', 'dex.dollar': 'pa$$word$' },
  };
  const manager = await SettingsManager.open(new FakeSource(objectsOf(world)));
  try {
    const configWith = (env: Record<string, string>): JsonObject =>
      parseYaml(generateDexConfig(manager.getSettings(), { disableTls: false, env }) ?? '') as JsonObject;
    const levels = ['trace', 'Debug', 'info', 'WARN', 'warning', 'error', 'fatal', 'panic', 'other'].map(
      (ARGOCD_LOG_LEVEL) => configWith({ ARGOCD_LOG_LEVEL, ARGOCD_LOG_FORMAT: 'json' })['logger'],
    );
    assert.deepEqual(
      levels,
      ['DEBUG', 'DEBUG', 'INFO', 'WARN', 'WARN', 'ERROR', 'ERROR', 'ERROR', 'other'].map((level) => ({
        level,
        format: 'json',
      })),
    );
    const passwords = ['true', 'false', '0', 'x'].map((DEX_EXPAND_ENV) => {
      const [connector] = configWith({ DEX_EXPAND_ENV })['connectors'] as { config: { bindPW: string } }[];
      return connector?.config.bindPW;
    });
    assert.deepEqual(passwords, ['pa$$$$word$$', 'pa$$word$', 'pa$$word$', 'pa$$$$word$$']);
  } finally {
    await manager.close();
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

interface Reply {
  readonly status: number | undefined;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

const ask = (
  address: string,
  path: string,
  headers: Record<string, string> = {},
  body = '',
): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const method = body === '' ? 'GET' : 'POST';
    const request = httpRequest(
      `http://${address}${path}`,
      { method, headers, agent: false },
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, headers: response.headers, body: text });
      },
    );
    request.on('error', reject);
    request.end(body);
  });

/** Plays Dex behind the proxy. */
async function withProxy(
  dex: RequestListener,
  work: (address: string, logged: string[]) => Promise<void>,
): Promise<void> {
  const backend = createServer(dex);
  const logged: string[] = [];
  const logger = createLogger({ write: (line) => void logged.push(line) });
  const proxy = createServer(createDexProxy({ address: await listen(backend) }, '/base', logger));
  try {
    await work(await listen(proxy), logged);
  } finally {
    await Promise.all([close(proxy), close(backend)]);
  }
}

test('requests to Dex are passed on without headers that are not for it', async () => {
  const seen: { url: string | undefined; headers: IncomingMessage['headers']; body: string }[] = [];
  const dex: RequestListener = async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    seen.push({ url: request.url, headers: request.headers, body });
    response.writeHead(201, { 'X-Answer': 'yes', Connection: 'X-Hop', 'X-Hop': 'no' }).end('from dex');
  };
  await withProxy(dex, async (address) => {
    const reply = await ask(
      address,
      '/api/dex/auth?a=b%2Fc',
      { 'X-Mine': '1', 'X-Forwarded-For': '1.2.3.4', Connection: 'close, X-Drop', 'X-Drop': 'x' },
      'code=1',
    );
    assert.equal(reply.status, 201);
    assert.equal(reply.body, 'from dex');
    assert.equal(reply.headers['x-answer'], 'yes');
    assert.equal(reply.headers['x-hop'], undefined);
    const [request] = seen;
    assert.equal(request?.url, '/base/api/dex/auth?a=b%2Fc');
    assert.equal(request?.body, 'code=1');
    assert.equal(request?.headers['x-mine'], '1');
    assert.equal(request?.headers['x-drop'], undefined);
    assert.equal(request?.headers['x-forwarded-for'], undefined);
    assert.notEqual(request?.headers.host, address);
  });
});

test('users get back to the login page when Dex fails', async () => {
  const dex: RequestListener = (_request, response) =>
    void response.writeHead(500, { 'Content-Type': 'text/html' }).end('<b>secret reason</b>');
  await withProxy(dex, async (address, logged) => {
    const reply = await ask(address, '/api/dex/callback');
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, '/base/login?has_sso_error=true');
    assert.equal(reply.body, '');
    assert.match(logged.join('\n'), /received error from dex: <b>secret reason<\/b>/);
  });
  const broken: RequestListener = (request) => void request.socket.destroy();
  await withProxy(broken, async (address) => {
    assert.equal((await ask(address, '/api/dex/callback')).status, 502);
  });
});

test('Dex is only trusted with the certificate that it must have', async () => {
  const names = { hosts: ['127.0.0.1'], organization: 'Example' };
  const [own, other] = await Promise.all([generateSelfSigned(names), generateSelfSigned(names)]);
  const server = createTlsServer(
    { cert: own.certificate, key: own.privateKey },
    (_request, response) => void response.end('dex'),
  );
  const address = await listen(server);
  const strictFor = (pem: string): DexConnection => ({
    address: `https://${address}`,
    tls: { strict: { ca: pem, certificate: Buffer.from(pem.replace(/-----.*-----|\s/g, ''), 'base64') } },
  });
  // The client asks for the public address, but goes to Dex.
  const fetch = async (dex: DexConnection): Promise<string> => {
    try {
      const url = 'https://argocd.example.com/api/dex/keys';
      return (await createSender(dexClientOptions(dex))({ method: 'GET', url })).body;
    } catch (error) {
      return errorMessage(error);
    }
  };
  try {
    assert.equal(await fetch({ address, tls: {} }), 'dex');
    assert.equal(await fetch(strictFor(own.certificate)), 'dex');
    assert.match(await fetch(strictFor(other.certificate)), /^Get "https:.*certificate/);
    assert.match(await fetch({ address }), /^Get "http:/);
  } finally {
    await close(server);
  }
});
