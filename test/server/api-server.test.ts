/** A running server: TLS, single sign-on, metrics, attacks on the HTTP layer, and how it ends. */
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { connect as connectTls } from 'node:tls';
import { gunzipSync } from 'node:zlib';
import { signToken } from '../../src/auth/jwt.ts';
import { ArgoError } from '../../src/errors.ts';
import { createLogger } from '../../src/log.ts';
import {
  type ApplicationService,
  type HttpHandler,
  RpcClient,
  type ServerExtra,
} from '../../src/rpc/index.ts';
import { ServerMetrics } from '../../src/server/metrics.ts';
import { discoveryOf } from '../auth/test-provider.ts';
import { createCertificate, temporaryDirectory } from '../git/support.ts';
import { configMapOf, secretOf } from '../settings/fake-source.ts';
import { compareScene, send, serveScene, tokenOf } from './scene.ts';
import { serve } from './support.ts';

const PART_OF = { 'app.kubernetes.io/part-of': 'argocd' };
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

/** Tries until `check` does not throw any more. */
async function eventually(check: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (attempt > 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/** The certificate that a new connection gets. */
const certificateOf = (port: number): Promise<X509Certificate> =>
  new Promise((resolve, reject) => {
    const socket = connectTls({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const certificate = socket.getPeerX509Certificate();
      socket.destroy();
      if (certificate) resolve(certificate);
      else reject(new Error('no certificate'));
    });
    socket.on('error', reject);
  });

const textOf = async (message: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

const getOverTls = (port: number, path: string): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const request = httpsRequest(
      { host: '127.0.0.1', port, path, rejectUnauthorized: false, agent: false },
      resolve,
    );
    request.on('error', reject);
    request.end();
  });

test('TLS with a certificate that changes, and HTTP on the same port', async (t) => {
  const [first, second] = [createCertificate('one.example.com'), createCertificate('two.example.com')];
  const { server, put } = await serveScene(t, {
    objects: [secretOf('argocd-server-tls', { 'tls.crt': first.cert, 'tls.key': first.key }, PART_OF)],
    options: { insecure: false },
  });
  const { port } = server;
  assert.equal((await certificateOf(port)).fingerprint256, new X509Certificate(first.cert).fingerprint256);
  assert.equal(await textOf(await getOverTls(port, '/healthz')), 'ok\n');

  const plain = `http://127.0.0.1:${port}`;
  const answer = await send(plain, { path: '/applications?x=1', headers: { host: 'argocd.example.com' } });
  assert.equal(answer.status, 307);
  assert.equal(answer.headers.location, 'https://argocd.example.com/applications?x=1');
  // Nobody sends the token of a user without encryption.
  assert.equal((await send(plain, { as: 'admin:login', path: '/api/v1/projects' })).status, 307);

  put(secretOf('argocd-server-tls', { 'tls.crt': second.cert, 'tls.key': second.key }, PART_OF));
  const expected = new X509Certificate(second.cert).fingerprint256;
  await eventually(async () => assert.equal((await certificateOf(port)).fingerprint256, expected));

  put(secretOf('argocd-server-tls', { 'tls.crt': 'nonsense', 'tls.key': 'nonsense' }, PART_OF));
  await settle();
  assert.equal((await certificateOf(port)).fingerprint256, expected);
});

test('a certificate of its own', async (t) => {
  const { server } = await serveScene(t, { options: { insecure: false } });
  const certificate = await certificateOf(server.port);
  assert.match(certificate.subject, /O=Argo CD/);
  assert.match(certificate.subjectAltName ?? '', /DNS:argocd-server\.argocd\.svc/);
});

test('single sign-on that changes without a restart', async (t) => {
  const startProvider = async (): Promise<string> => {
    const url: string = await serve(t, (request, response) => {
      if (request.url !== '/.well-known/openid-configuration') response.writeHead(404).end();
      else
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(discoveryOf(url)));
    });
    return url;
  };
  const [one, two] = [await startProvider(), await startProvider()];
  const dex: HttpHandler = (request, response) => void response.end(`dex ${request.url}`);
  const dexUrl = await serve(t, dex);
  const login = async (): Promise<string> => {
    const { status, headers } = await send(url, { path: '/auth/login' });
    return `${status} ${headers.location?.split('?')[0]}`;
  };
  const own = 'https://argocd.example.com';
  const oidc = (issuer: string) =>
    configMapOf('argocd-cm', {
      url: own,
      'oidc.config': JSON.stringify({
        name: 'Example',
        issuer,
        clientID: 'argocd',
        clientSecret: '$oidc.secret',
      }),
    });
  const { url, put } = await serveScene(t, {
    secret: { 'oidc.secret': 'hidden' },
    options: { baseHref: '/argo', dex: { address: dexUrl } },
  });

  assert.equal((await send(url, { path: '/auth/login' })).status, 404);
  assert.equal((await send(url, { path: '/api/dex/keys' })).status, 404);
  put(oidc(one));
  await eventually(async () => assert.equal(await login(), `303 ${one}/authorize`));
  put(oidc(two));
  await eventually(async () => assert.equal(await login(), `303 ${two}/authorize`));

  const query = '/auth/login?return_url=';
  for (const target of ['https://evil.example.com/', '//evil.example.com/', `${own}.evil.example.com/`])
    assert.equal((await send(url, { path: query + encodeURIComponent(target) })).status, 400, target);
  assert.equal(
    (await send(url, { path: query + encodeURIComponent(`${own}/argo/applications`) })).status,
    303,
  );

  put(configMapOf('argocd-cm', { url: own, 'dex.config': 'connectors: [{type: github, id: a, name: b}]' }));
  await eventually(async () => {
    const { status, body } = await send(url, { path: '/api/dex/keys?x=1' });
    assert.deepEqual([status, body.toString()], [200, 'dex /argo/api/dex/keys?x=1']);
  });
});

test('a new token for a session that ends soon', async (t) => {
  const { url, put } = await serveScene(t);
  const now = Math.floor(Date.now() / 1000);
  const claims = { subject: 'admin:login', issuedAt: now - 3600, id: 'one' };
  const token = signToken({ ...claims, expiresAt: now + 60 }, Buffer.from('test-signature'));
  put(configMapOf('argocd-cm', {}));
  const { headers } = await send(url, {
    path: '/api/v1/session/userinfo',
    headers: { cookie: `argocd.token=${token}` },
  });
  const [cookie = ''] = headers['set-cookie'] ?? [];
  assert.match(cookie, /^argocd\.token=[\w-]+\.[\w-]+\.[\w-]+; path=\/; SameSite=lax; httpOnly$/);
  assert.ok(!cookie.includes(token));
});

test('scripts of extensions, downloads and the description of the API', async (t) => {
  const directory = temporaryDirectory();
  const extensions = join(directory, 'extensions');
  mkdirSync(join(extensions, 'more'), { recursive: true });
  const write = (name: string, text: string): void => writeFileSync(join(extensions, name), text);
  write('extension-b.js', 'b()');
  write('more/extension.js', 'more()');
  write('other.js', 'other()');
  symlinkSync('/etc/passwd', join(extensions, 'extension-link.js'));
  const program = join(directory, 'argocd');
  writeFileSync(program, 'program');
  const { url } = await serveScene(t, { options: { extensionsDirectory: extensions, cliPath: program } });

  const { headers, body } = await send(url, {
    path: '/extensions.js',
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(headers['content-type'], 'application/javascript');
  const wrapped = (file: string, name: string, text: string): string =>
    `// source: ${extensions}/${file}/${name} \ntry {\n${text}\n} catch(e) { console.error('Extension ${name} failed to load:', e); }\n`;
  assert.equal(
    gunzipSync(body).toString(),
    wrapped('extension-b.js', 'extension-b.js', 'b()') +
      wrapped('more/extension.js', 'extension.js', 'more()'),
  );

  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  for (const name of ['argocd-linux', `argocd-linux-${arch}`]) {
    const download = await send(url, { path: `/download/${name}` });
    assert.deepEqual([download.status, download.body.toString()], [200, 'program']);
  }
  const page = await send(url, { path: '/swagger-ui' });
  assert.deepEqual([page.status, page.headers['content-security-policy']], [200, "frame-ancestors 'none'"]);
});

test('metrics on a port of their own', async (t) => {
  const { server, url } = await serveScene(t);
  await send(url, { path: '/api/version' });
  await send(url, {
    method: 'POST',
    path: '/api/v1/session',
    body: { username: 'admin', password: 'password' },
  });
  await send(url, { method: 'POST', path: '/api/v1/session', body: { username: 'admin', password: 'x' } });
  const { body } = await send(`http://127.0.0.1:${server.metricsPort}`, { path: '/metrics' });
  const text = body.toString();
  const method = 'grpc_method="Version",grpc_service="version.VersionService",grpc_type="unary"';
  for (const line of [
    'argocd_login_request_total{status="success"} 1',
    'argocd_login_request_total{status="failure"} 1',
    `grpc_server_started_total{${method}} 1`,
    `grpc_server_handled_total{grpc_code="OK",${method}} 1`,
    `grpc_server_handled_total{grpc_code="Internal",${method}} 0`,
  ])
    assert.ok(text.includes(`${line}\n`), `${line} is missing`);
  assert.equal((await send(url, { path: '/metrics' })).status, 404);

  const metrics = new ServerMetrics();
  metrics.redis.redisRequest('get', false, 1);
  await compareScene(
    t,
    'metrics',
    {
      options: { metrics },
      steps: [
        { as: 'admin:login', path: '/api/v1/session/userinfo' },
        { path: '/metrics', isForMetrics: true },
      ],
    },
    (answer, { isForMetrics }) =>
      isForMetrics ? { ...answer, headers: {}, body: familiesOf(String(answer.body)) } : answer,
  );
});

/**
 * Names, types, descriptions and labels of metrics. The series themselves depend on what happened. Go tells about its
 * own memory, and the handler of webhooks is not a part of this server.
 */
function familiesOf(text: string): string[] {
  const isOther = (line: string): boolean => /^(# (HELP|TYPE) )?(go_|process_|argocd_webhook_)/.test(line);
  const lines = text.split('\n').filter((line) => !isOther(line));
  return [
    ...new Set(
      lines.map((line) =>
        line.startsWith('#') ? line : line.replace(/="[^"]*"/g, '').replace(/ [^ ]+$/, ''),
      ),
    ),
  ].sort();
}

/** Sends bytes as they are and returns all that comes back until the server closes the connection. */
const exchange = (port: number, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let answer = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('no answer')));
    socket.on('data', (chunk) => {
      answer += chunk.toString('latin1');
    });
    // The server may reset the connection after its answer when it has not read everything.
    socket.on('error', (error) => (answer === '' ? reject(error) : resolve(answer)));
    socket.on('close', () => resolve(answer));
  });

const headOf = (path: string, ...headers: string[]): string =>
  [`GET ${path} HTTP/1.1`, 'Host: argocd.example.com', 'Connection: close', ...headers, '', ''].join('\r\n');

test('strange requests', async (t) => {
  const { cert, key } = createCertificate('one.example.com');
  const page = join(import.meta.dirname, '..', 'fixtures', 'server', 'ui');
  const { server } = await serveScene(t, { options: { uiAssets: page } });
  const secure = await serveScene(t, {
    secret: { 'tls.crt': cert, 'tls.key': key },
    options: { insecure: false },
  });
  const { port } = server;
  const statusOf = (answer: string): string => answer.split(' ', 2)[1] ?? '';

  await t.test('too much in the head', async () => {
    assert.equal(statusOf(await exchange(port, headOf('/', `X-Long: ${'x'.repeat(2_000_000)}`))), '431');
  });
  await t.test('no HTTP at all', async () => {
    assert.equal(statusOf(await exchange(port, 'hello\r\n\r\n')), '400');
  });
  await t.test('two lengths of the body', async () => {
    const both = headOf('/api/v1/session', 'Content-Length: 5', 'Transfer-Encoding: chunked');
    assert.equal(statusOf(await exchange(port, both)), '400');
  });
  await t.test('paths that leave the directory', async () => {
    for (const path of [
      '/../../../../etc/passwd',
      '/..%2f..%2f..%2fetc/passwd',
      '/%2e%2e/scene.ts',
      '/..\\ui',
    ]) {
      const answer = await exchange(port, headOf(path));
      // Like Go, the server sends clients to the path without dots.
      assert.match(statusOf(answer), /^(307|404)$/, path);
      assert.doesNotMatch(answer, /^location: (?!\/etc\/passwd)/im);
    }
  });
  await t.test('line breaks in a redirect', async () => {
    for (const path of ['/%0d%0aSet-Cookie:x=1', '//evil.example.com/%0d%0aX:1']) {
      const answer = await exchange(secure.server.port, headOf(path));
      assert.equal(statusOf(answer), '307');
      assert.match(answer, /\r\nlocation: https:\/\/argocd\.example\.com\/[^\r\n]*\r\n/i);
      assert.doesNotMatch(answer, /\r\n(set-cookie|x):/i);
    }
  });
  await t.test('requests of other sites with the cookie of the user', async () => {
    const cookie = `argocd.token=${tokenOf('admin:login')}`;
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', '']) {
      const { status } = await send(`http://127.0.0.1:${port}`, {
        method: 'POST',
        path: '/api/v1/projects',
        headers: { cookie, 'content-type': type },
        body: { project: { metadata: { name: 'evil' } } },
      });
      assert.equal(status, 415);
    }
  });
  await t.test('connections that break', async () => {
    const reset = (text: string): Promise<void> =>
      new Promise((resolve) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(text, () => socket.resetAndDestroy());
        });
        socket.on('error', () => undefined);
        socket.on('close', () => resolve());
      });
    const websocket = headOf('/terminal', 'Upgrade: websocket').replace('close', 'Upgrade');
    for (const text of [
      websocket,
      headOf('/'),
      'GET / HT',
      'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n',
      '\x16\x03\x01',
    ])
      for (let count = 0; count < 5; count++) await reset(text);
    assert.equal(statusOf(await exchange(port, headOf('/healthz'))), '200');
    assert.equal(statusOf(await exchange(port, websocket)), '404');
  });
});

test('redirects to HTTPS below a root path', async (t) => {
  const { server } = await serveScene(t, { options: { insecure: false, rootPath: '/argo' } });
  const location = async (path: string): Promise<unknown> =>
    (await send(`http://127.0.0.1:${server.port}`, { path, headers: { host: 'argocd.example.com' } })).headers
      .location;
  assert.equal(await location('/argo/applications?x=1'), 'https://argocd.example.com/argo/applications?x=1');
  assert.equal(await location('/argo/argo/x'), 'https://argocd.example.com/argo/argo/x');
});

test('gRPC without a token: health, and clients that are too old', async (t) => {
  const { server } = await serveScene(t);
  const clientOf = (userAgent: string): RpcClient => {
    const client = new RpcClient({ address: `127.0.0.1:${server.port}`, tls: false, userAgent });
    t.after(() => client.close());
    return client;
  };
  assert.equal(await clientOf('argocd-client/v3.6.7').check(), 'SERVING');
  const version = (userAgent: string) => clientOf(userAgent).service('version.VersionService').version({});
  await assert.rejects(version('argocd-client/0.10.0'), /unsatisfied client version constraint/);
  for (const agent of ['argocd-client/3.6.7', 'argocd-client/3.6.7-rc1', 'foo/1.2.3'])
    assert.equal(typeof (await version(agent)).Version, 'string', agent);
});

test('logs logins without passwords, and refuses too many at once', async (t) => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', format: 'json', write: (line) => void lines.push(line) });
  const { url } = await serveScene(t, {
    config: { 'accounts.off': 'login', 'accounts.off.enabled': 'false' },
    options: { logger, env: { ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT: '1' } },
  });
  const login = async (username: string, password: string): Promise<number> =>
    (await send(url, { method: 'POST', path: '/api/v1/session', body: { username, password } })).status;
  const table: [username: string, password: string, status: number][] = [
    ['admin', 'password', 200],
    ['admin', 'wrong-password', 401],
    ['nobody', 'password', 401],
    ['off', 'password', 401],
    ['admin', '', 401],
  ];
  for (const [username, password, status] of table) {
    lines.length = 0;
    assert.equal(await login(username, password), status);
    const entry = lines.map((line) => JSON.parse(line)).find((line) => line['login.type'] === 'local');
    assert.equal(entry.username, username);
    assert.equal(entry.level, status === 200 ? 'info' : 'warning');
    assert.equal(entry.msg, status === 200 ? 'Login successful' : 'Login failed');
    assert.equal('error' in entry, status !== 200);
    if (password !== '') assert.doesNotMatch(lines.join('\n'), new RegExp(`"${password}"`));
  }
  const results = await Promise.all(Array.from({ length: 10 }, () => login('admin', 'password')));
  assert.deepEqual([...new Set(results)].sort(), [200, 401]);
  assert.equal(await login('admin', 'password'), 200);
});

test('makes neither a certificate nor a default project when they are not needed', async (t) => {
  const own = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'default' },
    spec: { description: 'My own' },
  };
  const { url, list } = await serveScene(t, { objects: [own] });
  const { body } = await send(url, { as: 'admin:login', path: '/api/v1/projects/default' });
  assert.equal(JSON.parse(body.toString()).spec.description, 'My own');
  const secrets = await list('v1', 'Secret');
  assert.ok(secrets.every(({ data }) => !('tls.crt' in Object(data))));
});

test('answers running requests before it ends', async (t) => {
  let finish = (): void => undefined;
  let isDone = false;
  const slow = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const applications: Partial<ApplicationService<ServerExtra>> = {
    async *watch() {
      yield { type: 'ADDED', application: { metadata: {}, spec: { project: '', destination: {} } } };
      await new Promise(() => undefined);
    },
  };
  const { server, url } = await serveScene(t, {
    options: {
      parts: ({ withSession }) => ({
        services: {
          'application.ApplicationService': applications as ApplicationService<ServerExtra>,
        },
        handlers: {
          '/slow': async (_request, response) => {
            await slow;
            isDone = true;
            response.end('done');
          },
          '/session': withSession((_request, response, claims) => void response.end(String(claims?.sub))),
        },
        close: () => assert.ok(isDone),
      }),
    },
  });
  assert.equal((await send(url, { path: '/session' })).status, 400);
  const cookie = `argocd.token=${tokenOf('admin:login')}`;
  assert.equal((await send(url, { path: '/session', headers: { cookie } })).body.toString(), 'admin');

  // A connection that waits, a stream and a request.
  const idle = await openSocket(t, server.port, headOf('/healthz').replace('close', 'keep-alive'));
  const client = new RpcClient({
    address: `127.0.0.1:${server.port}`,
    tls: false,
    metadata: { token: tokenOf('admin:login') },
  });
  t.after(() => client.close());
  const watch = client.service('application.ApplicationService').watch({});
  const running = send(url, { path: '/slow' });
  await settle();

  const start = performance.now();
  const closed = server.close();
  await settle();
  await assert.rejects(send(url, { path: '/healthz' }));
  finish();
  assert.equal((await running).body.toString(), 'done');
  await assert.rejects(async () => {
    for await (const _ of watch) await settle();
  }, ArgoError);
  await closed;
  assert.ok(performance.now() - start < 2000);
  if (!idle.destroyed) await once(idle, 'close');
});

const openSocket = (t: TestContext, port: number, text: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text, () => resolve(socket)));
    socket.resume();
    socket.on('error', reject);
    t.after(() => socket.destroy());
  });
