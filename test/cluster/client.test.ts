/** The client against a fake API server: retries, chunks, watches, headers, credentials, TLS and proxies. */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { type TestContext, test } from 'node:test';
import type { ClusterConfig } from '../../src/api/types.ts';
import { isExpired } from '../../src/cluster/api-error.ts';
import { KubeClient, type KubeClientOptions } from '../../src/cluster/client.ts';
import type { ClusterConnection } from '../../src/cluster/config.ts';
import { proxyFromEnvironment } from '../../src/cluster/proxy.ts';
import { RateLimiter } from '../../src/cluster/rate-limiter.ts';
import type { WatchEvent } from '../../src/cluster/watch.ts';
import { nameOf } from '../../src/kube/types.ts';
import { createCertificate } from '../git/support.ts';
import { startApi, until } from './support/cache.ts';
import type { FakeApiServer } from './support/fake-api-server.ts';
import { makeObject } from './support/guestbook.ts';

const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps', namespaced: true };
const VERSION = { path: '/version' };
const configMap = (name: string) => makeObject('v1', 'ConfigMap', name);

function clientFor(
  t: TestContext,
  connection: ClusterConnection,
  options: KubeClientOptions = {},
): KubeClient {
  const client = new KubeClient(connection, { qps: 10_000, ...options });
  t.after(() => client.close());
  return client;
}

/** Lets the server fail the first requests for config maps with a status. */
function failFirst(
  api: FakeApiServer,
  times: number,
  status: number,
  headers: Record<string, string> = {},
): void {
  let left = times;
  api.intercept = ({ path }) =>
    path.endsWith('/configmaps') && left-- > 0 ? { status, body: 'not now', headers } : undefined;
}

test('requests are repeated when the server says when', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection);
  const now = { 'Retry-After': '0' };

  failFirst(api, 3, 429, now);
  await client.create(CONFIG_MAPS, configMap('a'));
  assert.equal(api.requests.length, 4);

  failFirst(api, 10, 503, now);
  await client.list(CONFIG_MAPS);
  failFirst(api, 11, 503, now);
  await assert.rejects(client.list(CONFIG_MAPS), { statusCode: 503 });

  failFirst(api, 1, 503);
  await assert.rejects(client.list(CONFIG_MAPS), { statusCode: 503 });
  failFirst(api, 1, 409, now);
  await assert.rejects(client.list(CONFIG_MAPS), { code: 'CONFLICT' });
});

test('more attempts can be asked for', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection, { retry: { attempts: 2, delayMs: 1 } });
  failFirst(api, 2, 500);
  await client.create(CONFIG_MAPS, configMap('a'));
  failFirst(api, 3, 500);
  await assert.rejects(client.list(CONFIG_MAPS), { statusCode: 500 });
  failFirst(api, 1, 501);
  await assert.rejects(client.list(CONFIG_MAPS), { statusCode: 501 });
});

test('only reads are repeated when the connection breaks', async (t) => {
  const api = await startApi(t, configMap('a'));
  const client = clientFor(t, api.connection);
  let left = 1;
  api.intercept = () => {
    if (left-- > 0) api.dropConnections();
    return undefined;
  };
  assert.equal(nameOf(await client.get(CONFIG_MAPS, 'a', { namespace: 'default' })), 'a');
  left = 1;
  await assert.rejects(client.create(CONFIG_MAPS, configMap('b')), {
    code: 'UNAVAILABLE',
    message: `Post "${client.server}/api/v1/namespaces/default/configmaps": EOF`,
  });
});

test('long lists are read in chunks', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const api = await startApi(t, ...names.map(configMap));
  const client = clientFor(t, api.connection);
  const read = async (onChunk = (): void => {}): Promise<string[][]> => {
    const chunks: string[][] = [];
    for await (const { items } of client.listAll(CONFIG_MAPS, { limit: 2 })) {
      chunks.push(items.map((item) => `${item.apiVersion} ${item.kind} ${nameOf(item)}`));
      onChunk();
    }
    return chunks;
  };
  const line = (name: string): string => `v1 ConfigMap ${name}`;
  assert.deepEqual(await read(), [['a', 'b'].map(line), ['c', 'd'].map(line), ['e'].map(line)]);
  // The rest comes as a full list when the first chunks are too old.
  const compact = (): void => {
    api.put(configMap('z'));
    api.compact();
  };
  assert.deepEqual(await read(compact), [['a', 'b'].map(line), [...names, 'z'].map(line)]);
});

test('names cannot change the path of a request', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection);
  const get = (name: string, namespace = 'default'): Promise<unknown> =>
    client.get(CONFIG_MAPS, name, { namespace });
  await assert.rejects(get('a/b'), { message: `invalid resource name "a/b": [may not contain '/']` });
  await assert.rejects(get('a%2f'), { message: `invalid resource name "a%2f": [may not contain '%']` });
  await assert.rejects(get('..'), { message: `invalid resource name "..": [may not be '..']` });
  await assert.rejects(get(''), { message: 'resource name may not be empty' });
  await assert.rejects(get('a', '../x'), { message: `invalid namespace name "../x": [may not contain '/']` });
  await assert.rejects(get('a', ''), {
    message: 'an empty namespace may not be set when a resource name is provided',
  });
  await assert.rejects(client.exec('default', 'a/b', { command: ['id'] }), { code: 'INVALID_ARGUMENT' });
  assert.equal(api.requests.length, 0);
  await assert.rejects(get('a b?c'), { code: 'NOT_FOUND' });
  assert.equal(api.requests[0]?.path, '/api/v1/namespaces/default/configmaps/a%20b%3Fc');
});

test('requests carry the names of the program and of the user it acts for', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection, { userAgent: 'argocd-application-controller/v3' });
  const extra = { 'example.com/Project': ['a', 'b'] };
  const other = client.derive({ impersonate: { userName: 'jane', uid: '7', groups: ['x', 'y'], extra } });
  await client.requestJson(VERSION);
  await other.requestJson(VERSION);
  const [own, impersonated] = api.requests.map(({ headers }) => headers);
  assert.equal(own?.['user-agent'], 'argocd-application-controller/v3');
  assert.equal(own?.['impersonate-user'], undefined);
  assert.equal(impersonated?.['impersonate-user'], 'jane');
  assert.equal(impersonated?.['impersonate-uid'], '7');
  assert.equal(impersonated?.['impersonate-group'], 'x, y');
  assert.equal(impersonated?.['impersonate-extra-example.com%2fproject'], 'a, b');
});

test('writes pass on their options', async (t) => {
  const api = await startApi(t, configMap('a'));
  const client = clientFor(t, api.connection, { serverTimeoutSeconds: 32 });
  const last = (): string => {
    const { method, query, body } = api.requests.at(-1) ?? assert.fail();
    return `${method} ${query.toString()} ${body}`;
  };
  await client.patch(CONFIG_MAPS, 'a', 'merge', { data: { x: '1' } }, { namespace: 'default', dryRun: true });
  assert.equal(last(), 'PATCH dryRun=All&timeout=32s {"data":{"x":"1"}}');
  await client.patch(
    CONFIG_MAPS,
    'a',
    'apply',
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a' } },
    { namespace: 'default', force: true, fieldManager: 'me', fieldValidation: 'Strict' },
  );
  assert.match(last(), /^PATCH fieldManager=me&fieldValidation=Strict&force=true&timeout=32s /);
  await client.delete(CONFIG_MAPS, 'a', {
    namespace: 'default',
    propagationPolicy: 'Foreground',
    gracePeriodSeconds: 0,
  });
  assert.equal(
    last(),
    'DELETE timeout=32s {"apiVersion":"v1","gracePeriodSeconds":0,"kind":"DeleteOptions","propagationPolicy":"Foreground"}',
  );
});

test('logs are read as a stream', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection);
  api.intercept = () => ({ status: 200, body: 'one\ntwo\n' });
  const options = { container: 'main', follow: true, tailLines: 2, previous: false, timestamps: true };
  assert.equal(await text(await client.logs('default', 'web', options)), 'one\ntwo\n');
  const [request] = api.requests;
  assert.equal(request?.path, '/api/v1/namespaces/default/pods/web/log');
  assert.equal(
    request?.query.toString(),
    'container=main&follow=true&tailLines=2&previous=false&timestamps=true',
  );
  api.intercept = undefined;
  await assert.rejects(client.logs('default', 'web'), { code: 'NOT_FOUND', message: 'pods "web" not found' });
});

test('warnings of the server are passed on', async (t) => {
  const api = await startApi(t);
  const warnings: string[] = [];
  const client = clientFor(t, api.connection, { onWarning: (text) => warnings.push(text) });
  api.intercept = () => ({
    status: 200,
    body: {},
    headers: { Warning: '299 - "v1 is deprecated, use \\"v2\\"", 299 - "second"' },
  });
  await client.requestJson(VERSION);
  assert.deepEqual(warnings, ['v1 is deprecated, use "v2"', 'second']);
});

test('a watch ends with its connection, its signal or its client', async (t) => {
  const api = await startApi(t, configMap('a'));
  const client = clientFor(t, api.connection);
  const watch = async (signal?: AbortSignal): Promise<string[]> => {
    const seen: string[] = [];
    for await (const { type, object } of client.watch(CONFIG_MAPS, { signal }))
      seen.push(`${type} ${nameOf(object)}`);
    return seen;
  };
  const watching = watch();
  await until(() => api.watchCount() === 1);
  api.put(configMap('b'));
  api.remove('v1', 'ConfigMap', 'default', 'a');
  await new Promise((resolve) => setTimeout(resolve, 20));
  api.dropConnections();
  assert.deepEqual(await watching, ['ADDED a', 'ADDED b', 'DELETED a']);

  const abort = new AbortController();
  const aborted = assert.rejects(watch(abort.signal), { code: 'ABORTED' });
  const closed = assert.rejects(watch(), { code: 'ABORTED' });
  await until(() => api.watchCount() === 2);
  abort.abort();
  await aborted;
  client.close();
  await closed;
  await until(() => api.watchCount() === 0);
  await assert.rejects(client.requestJson(VERSION), { code: 'ABORTED' });

  for await (const _event of clientFor(t, api.connection).watch(CONFIG_MAPS)) break;
  await until(() => api.watchCount() === 0);
});

test('a lasting watch goes on where the last connection ended', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection);
  const events: WatchEvent[] = [];
  const { resourceVersion } = api;
  const watching = (async () => {
    for await (const event of client.watchForever(CONFIG_MAPS, { resourceVersion })) events.push(event);
  })();
  await until(() => api.watchCount() === 1);
  api.put(configMap('a'));
  await until(() => events.length === 1);
  api.dropConnections();
  api.put(configMap('b'));
  await until(() => events.length === 2);
  assert.deepEqual(
    events.map(({ object }) => nameOf(object)),
    ['a', 'b'],
  );
  // A bookmark lets it survive a compaction, although it saw no change.
  api.put(makeObject('v1', 'Secret', 'other'));
  api.sendBookmarks();
  await new Promise((resolve) => setTimeout(resolve, 20));
  api.compact();
  api.dropConnections();
  api.put(configMap('c'));
  await until(() => events.length === 3);
  // Without one it has to start over.
  api.dropConnections();
  api.put(configMap('d'));
  api.compact();
  const error = await watching.catch((reason: unknown) => reason);
  assert.equal(isExpired(error), true);
});

test('a token file is read again when the server refuses the token', async (t) => {
  const api = await startApi(t);
  const directory = mkdtempSync(join(tmpdir(), 'token-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const tokenFile = join(directory, 'token');
  writeFileSync(tokenFile, 'one\n');
  api.intercept = ({ headers }) => (headers.authorization === 'Bearer one' ? { status: 401 } : undefined);
  const client = clientFor(t, { ...api.connection, tokenFile });
  await assert.rejects(client.requestJson(VERSION), { code: 'UNAUTHENTICATED' });
  writeFileSync(tokenFile, 'two');
  await client.requestJson(VERSION);
  assert.equal(api.requests.at(-1)?.headers.authorization, 'Bearer two');
});

test('a plugin hands out the token', async (t) => {
  const api = await startApi(t);
  const directory = mkdtempSync(join(tmpdir(), 'plugin-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const command = join(directory, 'plugin');
  const log = join(directory, 'log');
  writeFileSync(
    command,
    `#!/bin/sh
echo "$KUBERNETES_EXEC_INFO" >> "${log}"
n=$(wc -l < "${log}")
echo "{\\"kind\\": \\"ExecCredential\\", \\"apiVersion\\": \\"$API\\", \\"status\\": {\\"token\\": \\"$1-$n\\"}}"
`,
  );
  chmodSync(command, 0o755);
  const apiVersion = 'client.authentication.k8s.io/v1beta1';
  const config: ClusterConfig = {
    tlsClientConfig: { insecure: false },
    execProviderConfig: {
      command,
      args: ['token'],
      env: { API: apiVersion },
      apiVersion,
      provideClusterInfo: true,
    },
  };
  const connection = { ...api.connection, config };
  const client = clientFor(t, connection);
  await Promise.all([client.requestJson(VERSION), client.requestJson(VERSION)]);
  // The credentials are shared by all clients of the cluster.
  await clientFor(t, connection).requestJson(VERSION);
  assert.deepEqual(
    api.requests.map(({ headers }) => headers.authorization),
    Array(3).fill('Bearer token-1'),
  );
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
    kind: 'ExecCredential',
    apiVersion,
    spec: { interactive: false, cluster: { server: client.server } },
  });
  api.intercept = ({ headers }) => (headers.authorization === 'Bearer token-1' ? { status: 401 } : undefined);
  await assert.rejects(client.requestJson(VERSION), { code: 'UNAUTHENTICATED' });
  await client.requestJson(VERSION);
  assert.equal(api.requests.at(-1)?.headers.authorization, 'Bearer token-2');
});

test('a plugin that does not work is reported without its output', async (t) => {
  const api = await startApi(t);
  const apiVersion = 'client.authentication.k8s.io/v1';
  const problem = async (command: string, args: string[] = [], installHint = ''): Promise<string> => {
    const config: ClusterConfig = {
      tlsClientConfig: { insecure: false },
      execProviderConfig: { command, args, apiVersion, installHint },
    };
    const error = await clientFor(t, { ...api.connection, config })
      .requestJson(VERSION)
      .catch((reason: unknown) => reason);
    assert.ok(error instanceof Error);
    return error.message.replace(`Get "${api.connection.server}/version": `, '');
  };
  assert.match(
    await problem('no-such-plugin', [], 'install it'),
    /^getting credentials: exec: executable no-such-plugin not found\n\nIt looks like.*plugins\n\ninstall it$/s,
  );
  assert.equal(
    await problem('sh', ['-c', 'exit 3']),
    'getting credentials: exec: executable sh failed with exit code 3',
  );
  assert.equal(
    await problem('echo', ['secret']),
    'getting credentials: decoding stdout: the output is not valid JSON',
  );
  assert.equal(
    await problem('echo', [`{"kind": "ExecCredential", "apiVersion": "${apiVersion}", "status": {}}`]),
    "getting credentials: exec plugin didn't return a token or cert/key pair",
  );
  assert.equal(
    await problem('echo', [
      '{"kind": "ExecCredential", "apiVersion": "client.authentication.k8s.io/v1beta1"}',
    ]),
    'getting credentials: exec plugin is configured to use API version client.authentication.k8s.io/v1, plugin returned version client.authentication.k8s.io/v1beta1',
  );
});

/** Listens on a free local port until the end of the test and returns the port. */
async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as AddressInfo).port;
}

const base64 = (text: string): string => Buffer.from(text).toString('base64');

/** An API server with TLS that answers with the name in the client certificate. */
async function startTlsServer(t: TestContext) {
  const own = createCertificate('localhost');
  const login = createCertificate('jane');
  const server = createHttpsServer(
    { ...own, ca: login.cert, requestCert: true, rejectUnauthorized: false },
    (request, response) => {
      const { subject } = (request.socket as import('node:tls').TLSSocket).getPeerCertificate();
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ user: subject?.CN ?? '' }));
    },
  );
  const port = await listen(t, server);
  return { server: `https://localhost:${port}`, port, own, login };
}

test('the server must have the right certificate', async (t) => {
  const { server, port, own, login } = await startTlsServer(t);
  const request = (tls: Partial<ClusterConfig['tlsClientConfig']>, url = server): Promise<unknown> =>
    clientFor(t, { server: url, config: { tlsClientConfig: { insecure: false, ...tls } } }).requestJson(
      VERSION,
    );
  const verify = 'tls: failed to verify certificate: x509: ';
  const caData = base64(own.cert);
  await assert.rejects(request({}), {
    message: `Get "${server}/version": ${verify}certificate signed by unknown authority`,
  });
  await assert.rejects(request({ caData, serverName: 'other.example.com' }), { code: 'UNAVAILABLE' });
  assert.deepEqual(await request({ insecure: true }), { user: '' });
  assert.deepEqual(await request({ caData }), { user: '' });
  assert.deepEqual(await request({ caData, serverName: 'localhost' }, `https://127.0.0.1:${port}`), {
    user: '',
  });
  const certData = base64(login.cert);
  assert.deepEqual(await request({ caData, certData, keyData: base64(login.key) }), { user: 'jane' });
  assert.throws(() => request({ caData: base64('no certificate') }), {
    code: 'CONFIG_INVALID',
    message: 'unable to load root certificates: unable to parse bytes as PEM block',
  });
  assert.throws(() => request({ caData, insecure: true }), { code: 'CONFIG_INVALID' });
});

/** Passes on everything between two sockets. */
function pipeBoth(one: Socket, two: Socket): void {
  one.pipe(two).pipe(one);
  one.on('error', () => two.destroy());
  two.on('error', () => one.destroy());
  one.on('close', () => two.destroy());
}

/** Reads what a client sends next. */
const receive = (socket: Socket): Promise<Buffer> =>
  new Promise((resolve) => {
    socket.once('data', (data) => {
      socket.pause();
      resolve(data);
    });
    socket.resume();
  });

test('an HTTP proxy opens a tunnel for encrypted connections', async (t) => {
  const clients: KubeClient[] = [];
  t.after(() => {
    for (const client of clients) client.close();
  });
  const { server, port, own } = await startTlsServer(t);
  let status = '200 Connection established';
  const heads: string[] = [];
  const proxy = createServer(async (socket) => {
    heads.push((await receive(socket)).toString());
    socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
    if (status.startsWith('200')) pipeBoth(socket, connect(port, 'localhost'));
    else socket.end();
  });
  const proxyUrl = `http://me:p%40ss@127.0.0.1:${await listen(t, proxy)}`;
  const config = { tlsClientConfig: { insecure: false, caData: base64(own.cert) }, proxyUrl };
  const allowedClient = clientFor(t, { server, config });
  clients.push(allowedClient);
  assert.deepEqual(await allowedClient.requestJson(VERSION), { user: '' });
  const address = server.slice('https://'.length);
  assert.deepEqual(heads, [
    `CONNECT ${address} HTTP/1.1\r\nHost: ${address}\r\nProxy-Authorization: Basic ${base64('me:p@ss')}\r\n\r\n`,
  ]);
  status = '407 Proxy Authentication Required';
  const rejectedClient = clientFor(t, { server, config });
  clients.push(rejectedClient);
  await assert.rejects(rejectedClient.requestJson(VERSION), {
    message: `Get "${server}/version": Proxy Authentication Required`,
  });
});

test('an HTTP proxy gets the requests for plain connections', async (t) => {
  const api = await startApi(t);
  // The fake server stands in for the proxy: what counts is what it receives.
  let target = '';
  const proxy = createServer(async (socket) => {
    const head = (await receive(socket)).toString();
    target = head.split('\r\n')[0] ?? '';
    socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}');
  });
  const config = {
    tlsClientConfig: { insecure: false },
    proxyUrl: `http://127.0.0.1:${await listen(t, proxy)}`,
  };
  await clientFor(t, { server: 'http://api.example.com:8080/base', config }).requestJson(VERSION);
  assert.equal(target, 'GET http://api.example.com:8080/base/version HTTP/1.1');
  assert.equal(api.requests.length, 0);
});

test('a SOCKS5 proxy opens a connection and resolves the name', async (t) => {
  const api = await startApi(t);
  const received: Buffer[] = [];
  let code = 0;
  const proxy = createServer(async (socket) => {
    received.push(await receive(socket));
    socket.write(Buffer.from([5, 2]));
    received.push(await receive(socket));
    socket.write(Buffer.from([1, 0]));
    received.push(await receive(socket));
    socket.write(Buffer.from([5, code, 0, 1, 127, 0, 0, 1, 0, 80]));
    if (code === 0) pipeBoth(socket, connect(Number(new URL(api.connection.server).port), '127.0.0.1'));
  });
  const proxyUrl = `socks5://me:pw@127.0.0.1:${await listen(t, proxy)}`;
  const connection = {
    server: 'http://api.example.com',
    config: { tlsClientConfig: { insecure: false }, proxyUrl },
  };
  await clientFor(t, connection).requestJson(VERSION);
  assert.deepEqual(
    received.map((data) => data.toString('latin1')),
    ['\x05\x02\x00\x02', '\x01\x02me\x02pw', '\x05\x01\x00\x03\x0fapi.example.com\x00\x50'],
  );
  code = 5;
  await assert.rejects(clientFor(t, connection).requestJson(VERSION), {
    message: 'Get "http://api.example.com/version": socks connect to api.example.com:80: connection refused',
  });
});

test('the proxy of the environment follows the rules of Go', () => {
  // From golang.org/x/net/http/httpproxy.
  const urls: [NodeJS.ProcessEnv, string, string | undefined][] = [
    [{ HTTP_PROXY: '127.0.0.1:8080' }, 'http://example.com', 'http://127.0.0.1:8080'],
    [
      { HTTP_PROXY: 'cache.corp.example.com:1234' },
      'http://example.com',
      'http://cache.corp.example.com:1234',
    ],
    [{ HTTP_PROXY: 'localhost' }, 'http://example.com', 'http://localhost'],
    [{ HTTP_PROXY: 'socks5://127.0.0.1' }, 'http://example.com', 'socks5://127.0.0.1'],
    [{ HTTP_PROXY: 'http.tld', HTTPS_PROXY: 'secure.tld' }, 'http://insecure.tld/', 'http://http.tld'],
    [{ HTTP_PROXY: 'http.tld', HTTPS_PROXY: 'secure.tld' }, 'https://secure.tld/', 'http://secure.tld'],
    [{ HTTPS_PROXY: 'https://secure.tld' }, 'https://other.tld/', 'https://secure.tld'],
    [{ HTTP_PROXY: 'http.tld' }, 'https://secure.tld/', undefined],
    [{ HTTP_PROXY: 'upper', http_proxy: 'lower' }, 'http://example.com', 'http://lower'],
    [{ HTTP_PROXY: 'proxy', NO_PROXY: ':1' }, 'http://example.com', 'http://proxy'],
    [{ HTTP_PROXY: 'proxy', NO_PROXY: '示例.com' }, 'http://www.xn--fsq092h.com', undefined],
    [{ HTTP_PROXY: 'proxy', NO_PROXY: 'xn--fsq092h.com' }, 'http://www.示例.com', undefined],
    [{ HTTP_PROXY: 'proxy', NO_PROXY: '.示例.com' }, 'http://www.示例.com', undefined],
  ];
  for (const [env, url, expected] of urls)
    assert.equal(
      proxyFromEnvironment(new URL(url), env)?.href.replace(/\/$/, ''),
      expected,
      JSON.stringify([env, url]),
    );
  const noProxy =
    'foobar.com, .barbaz.net, *.wildcard.io, 192.168.1.1, 192.168.1.2:81, 192.168.1.3:80, 10.0.0.0/30, 2001:db8::52:0:1, [2001:db8::52:0:2]:443, [2001:db8::52:0:3]:80, 2002:db8:a::45/64';
  const direct =
    'localhost 127.0.0.1 127.0.0.2 [::1] 192.168.1.1 192.168.1.3 10.0.0.2 [2001:db8::52:0:1] [2001:db8::52:0:3] [2002:db8:a::123] www.barbaz.net foobar.com www.foobar.com nested.wildcard.io';
  const proxied =
    '[::2] 192.168.1.2 192.168.1.4 [2001:db8::52:0:2] [fe80::424b:c8be:1643:a1b6] barbaz.net foofoobar.com baz.com localhost.net local.localhost barbarbaz.net wildcard.io awildcard.io';
  const uses = (host: string, NO_PROXY: string): boolean =>
    proxyFromEnvironment(new URL(`http://${host}:80`), { HTTP_PROXY: 'proxy', NO_PROXY }) !== undefined;
  for (const host of direct.split(' ')) assert.equal(uses(host, noProxy), false, host);
  for (const host of proxied.split(' ')) assert.equal(uses(host, noProxy), true, host);
  for (const host of proxied.split(' ')) assert.equal(uses(host, '*'), false, host);
});

test('the kinds of Argo CD have a rate limit of their own', async (t) => {
  const api = await startApi(t);
  const client = clientFor(t, api.connection, { qps: 0.01, burst: 1 });
  const applications = { group: 'argoproj.io', version: 'v1alpha1', name: 'applications', namespaced: true };
  api.intercept = () => ({ status: 200, body: { items: [] } });
  await client.list(applications);
  await client.list(CONFIG_MAPS);
  for (const type of [applications, CONFIG_MAPS])
    await assert.rejects(client.list(type, { signal: AbortSignal.timeout(20) }), { code: 'ABORTED' });
  assert.equal(api.requests.length, 2);
});

test('the rate limiter allows a burst and then a steady flow', async () => {
  const limiter = new RateLimiter(100, 5);
  const start = performance.now();
  await Promise.all(Array.from({ length: 5 }, () => limiter.wait()));
  assert.ok(performance.now() - start < 40);
  await Promise.all(Array.from({ length: 10 }, () => limiter.wait()));
  assert.ok(performance.now() - start >= 95);
  await assert.rejects(limiter.wait(AbortSignal.abort()), {
    message: 'client rate limiter Wait returned an error: context canceled',
  });
});
