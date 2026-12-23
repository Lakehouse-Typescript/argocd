/** What the comparison with the original cannot show: broken connections, changes, and the end. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server, request as sendRequest } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from 'node:net';
import { type TestContext, test } from 'node:test';
import { sleep } from '../../../src/async.ts';
import { silentLogger } from '../../../src/log.ts';
import { offerUpgrade } from '../../../src/rpc/http.ts';
import { Backend } from '../../../src/server/extension/backend.ts';
import type { ConnectionLimits } from '../../../src/server/extension/config.ts';
import { ServerMetrics } from '../../../src/server/metrics.ts';
import { application, project } from '../application/objects.ts';
import { NAMESPACE, send } from '../application/programs.ts';
import { startScene } from '../application/scene.ts';
import { exchange, startService } from './services.ts';

const LIMITS: ConnectionLimits = {
  connectionTimeoutMs: 1000,
  keepAliveMs: 1000,
  idleConnectionTimeoutMs: 60_000,
  maxIdleConnections: 5,
};

/** Waits for something that takes a moment. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail(`timed out: ${condition}`);
}

async function listen(t: TestContext, server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A proxy in front of a service. Its answers have been sent when `statuses` has their status. */
async function startProxy(
  t: TestContext,
  service: string,
  {
    identity = {},
    limits = {},
  }: { identity?: Record<string, string>; limits?: Partial<ConnectionLimits> } = {},
): Promise<{ url: string; backend: Backend; statuses: number[]; warnings: string[] }> {
  const { protocol, host } = new URL(service);
  const warnings: string[] = [];
  const logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
  const target = { scheme: protocol.slice(0, -1), host, headers: [] };
  const backend = new Backend(target, { ...LIMITS, ...limits }, logger);
  const statuses: number[] = [];
  const server = createServer((request, response) => {
    void backend
      .forward(request, response, { path: request.url ?? '/', identity: new Map(Object.entries(identity)) })
      .then((status) => statuses.push(status));
  });
  server.on('upgrade', async (request, socket, head) => {
    const { ServerResponse } = await import('node:http');
    const response = new ServerResponse(request);
    response.assignSocket(socket as Socket);
    offerUpgrade(response, { socket, head });
    statuses.push(
      await backend.forward(request, response, { path: request.url ?? '/', identity: new Map() }),
    );
  });
  const url = await listen(t, server);
  t.after(() => backend.close());
  return { url, backend, statuses, warnings };
}

test('a client cannot remove the headers that say who it is', async (t) => {
  const service = await startService(t, 'one');
  const { url } = await startProxy(t, service, {
    identity: { 'argocd-username': 'jürgen', 'argocd-user-id': '' },
  });
  const headers = { connection: 'Argocd-Username, X-Other', 'argocd-user-id': 'forged', 'x-other': '1' };
  const { body } = await exchange(url, { path: '/', headers });
  const seen = JSON.parse(Buffer.from(body, 'latin1').toString('utf8')) as { headers: [string, string][] };
  assert.deepEqual(
    seen.headers.map(([name, value]) => [name, Buffer.from(value, 'latin1').toString('utf8')]),
    [
      ['Argocd-Username', 'jürgen'],
      ['X-Forwarded-For', '127.0.0.1'],
      ['X-Forwarded-Host', '<server>'],
      ['X-Forwarded-Proto', 'http'],
    ],
  );
});

test('large bodies pass in both directions', async (t) => {
  const service = createServer((request, response) => void request.pipe(response));
  const { url, statuses } = await startProxy(t, await listen(t, service));
  const part = Buffer.alloc(1 << 20, 'x');
  const { body, isComplete } = await exchange(url, {
    method: 'POST',
    path: '/',
    parts: Array(20).fill(part),
  });
  assert.equal(body.length, 20 << 20);
  assert.ok(isComplete);
  assert.deepEqual(statuses, [200]);
});

test('an answer that breaks off does not look complete', async (t) => {
  const { url } = await startProxy(t, await startService(t, 'one'));
  const { body, isComplete } = await exchange(url, { path: '/half' });
  assert.equal(body, 'half');
  assert.equal(isComplete, false);
});

test('the service learns that the client has gone', async (t) => {
  let isGone = false;
  const service = createServer((_request, response) => {
    response.on('close', () => {
      isGone = true;
    });
    response.write('something');
  });
  const { url, statuses, warnings } = await startProxy(t, await listen(t, service));
  const request = sendRequest(url);
  request.on('error', () => undefined);
  request.end();
  const [response] = (await once(request, 'response')) as [NodeJS.ReadableStream];
  await once(response, 'data');
  request.destroy();
  await until(() => isGone && statuses.length === 1);
  assert.deepEqual(warnings, []);
});

test('the client may leave before the service has answered', async (t) => {
  let isGone = false;
  const service = createServer((request) => {
    request.socket.on('close', () => {
      isGone = true;
    });
  });
  const { url, statuses, warnings } = await startProxy(t, await listen(t, service));
  const request = sendRequest(url, { method: 'POST' });
  request.on('error', () => undefined);
  request.write('the start of a body');
  await sleep(100);
  request.destroy();
  await until(() => isGone && statuses.length === 1);
  assert.deepEqual(warnings, []);
});

/** A service that closes each connection when its second request comes. */
async function startForgetfulService(t: TestContext): Promise<{ url: string; count: () => number }> {
  let connections = 0;
  const server = createTcpServer((socket) => {
    connections++;
    let requests = 0;
    socket.on('error', () => undefined);
    socket.on('data', () => {
      if (++requests > 1) socket.destroy();
      else socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    });
    t.after(() => socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, count: () => connections };
}

test('requests that only read are sent again when a kept connection is closed', async (t) => {
  const { url: service, count } = await startForgetfulService(t);
  const { url } = await startProxy(t, service);
  for (let number = 1; number <= 3; number++) {
    const { status, body } = await exchange(url, { path: '/' });
    assert.deepEqual([status, body], [200, 'ok']);
    assert.equal(count(), number);
  }
  // Nobody knows whether this one has already done something.
  assert.equal((await exchange(url, { method: 'POST', path: '/', parts: ['x'] })).status, 502);
});

test('services that cannot be reached or are not what they should be', async (t) => {
  const silent = createTcpServer((socket) =>
    socket.on('error', () => undefined).end('no HTTP at all\r\n\r\n'),
  );
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => silent.close());
  const { port } = silent.address() as AddressInfo;
  for (const service of [`http://127.0.0.1:${port}`, `https://127.0.0.1:${port}`, 'http://127.0.0.1:1']) {
    const { url, statuses, warnings } = await startProxy(t, service);
    assert.equal((await exchange(url, { path: '/' })).status, 502, service);
    assert.equal((await exchange(url, { method: 'POST', path: '/', parts: ['body'] })).status, 502, service);
    assert.deepEqual(statuses, [502, 502]);
    assert.equal(warnings.length, 2);
  }
});

test('a closed proxy ends its connections, a retired one when they are not used any more', async (t) => {
  const service = await startService(t, 'one');
  const { url, backend, statuses } = await startProxy(t, service);
  const { hostname, port } = new URL(url);
  const talk = async (): Promise<Socket> => {
    const socket = connect(Number(port), hostname);
    socket.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await once(socket, 'data');
    return socket;
  };
  const say = async (socket: Socket, text: string): Promise<string> => {
    socket.write(text);
    const [answer] = (await once(socket, 'data')) as [Buffer];
    return answer.toString();
  };
  const [leaving, staying] = [await talk(), await talk()];
  assert.equal(await say(leaving, 'hello'), 'HELLO');
  leaving.destroy();
  await until(() => statuses.length === 1);
  assert.deepEqual(statuses, [200]);
  backend.retire();
  assert.equal(await say(staying, 'still here'), 'STILL HERE');
  backend.close();
  await once(staying, 'close');
  await until(() => statuses.length === 2);
});

test('the server follows changes of the configuration and counts requests', async (t) => {
  const [one, two] = [await startService(t, 'one'), await startService(t, 'two')];
  const configuration = (service: string, name = 'a'): Record<string, string> => ({
    [`extension.config.${name}`]: `services: [{url: "${service}"}]`,
  });
  const metrics = new ServerMetrics();
  const { url, cluster } = await startScene(t, {
    options: { metrics },
    config: configuration(one),
    rbac: { 'policy.csv': 'p, role:admin, extensions, invoke, *, allow' },
    objects: [project('default'), application('guestbook')],
    steps: [],
  });
  const call = async (name = 'a'): Promise<unknown> => {
    const { status, body } = await send(url, {
      cookie: 'admin:login',
      path: `/extensions/${name}/`,
      headers: { 'Argocd-Application-Name': 'argocd:guestbook', 'Argocd-Project-Name': 'default' },
    });
    return status === 200 ? (JSON.parse(body.toString()) as { name: string }).name : status;
  };
  const configure = (data: Record<string, string>): void => {
    const metadata = {
      name: 'argocd-cm',
      namespace: NAMESPACE,
      labels: { 'app.kubernetes.io/part-of': 'argocd' },
    };
    cluster.put({ apiVersion: 'v1', kind: 'ConfigMap', metadata, data });
  };
  assert.equal(await call(), 'one');
  assert.match(metrics.registry.render(), /_extension_request_total\{extension="a",status="200"\} 1\n/);
  assert.match(metrics.registry.render(), /_extension_request_duration_seconds_count\{extension="a"\} 1\n/);
  configure(configuration(two));
  await until(async () => (await call()) === 'two');
  // Something is wrong: everything stays as it is.
  configure(configuration(one, 'a.b'));
  await sleep(200);
  assert.equal(await call(), 'two');
  configure({ ...configuration(one), ...configuration(two, 'b') });
  await until(async () => (await call()) === 'one');
  assert.equal(await call('b'), 'two');
  configure({});
  await until(async () => (await call()) === 404);
});
