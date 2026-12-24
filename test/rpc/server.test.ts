import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, constants } from 'node:http2';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { connect as connectTls, TLSSocket } from 'node:tls';
import { gzipSync } from 'node:zlib';
import { sleep } from '../../src/async.ts';
import { apiHandlers } from '../../src/rpc/api-handlers.ts';
import { Dispatcher } from '../../src/rpc/dispatch.ts';
import { grpcWebHandler } from '../../src/rpc/grpc-web.ts';
import { type HttpHandler, hijack, isUpgrade, respondText } from '../../src/rpc/http.ts';
import { httpsRedirect } from '../../src/rpc/router.ts';
import { RpcServer } from '../../src/rpc/server.ts';
import { Status } from '../../src/rpc/status.ts';
import { createCertificate } from '../git/support.ts';
import { collect, partly, startClient, startServer, until } from './support.ts';

const VERSION = 'version.VersionService';
const APPLICATION = 'application.ApplicationService';

const services = {
  [VERSION]: { version: async () => ({ Version: 'v1' }) },
};

const TIME = '2026-01-02T03:04:05Z';

const hello: HttpHandler = (_request, response) => respondText(response, 200, 'hello');

/** Sends bytes and returns everything that comes back until the server closes the connection. */
async function talk(socket: Socket, ...chunks: (string | Buffer)[]): Promise<string> {
  let answer = '';
  socket.setEncoding('latin1');
  socket.on('data', (text) => {
    answer += text;
  });
  socket.on('error', () => {});
  for (const chunk of chunks) {
    socket.write(chunk);
    await sleep(5);
  }
  if (!socket.destroyed) await once(socket, 'close');
  return answer;
}

const GET = 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';

test('one port for gRPC, gRPC-Web and HTTP, with and without TLS', async (t) => {
  const tls = createCertificate('localhost');
  const dispatcher = new Dispatcher({ services });
  const web = grpcWebHandler(dispatcher, {});
  const http: HttpHandler = (request, response) =>
    request.headers['content-type']?.startsWith('application/grpc-web')
      ? web(request, response)
      : hello(request, response);
  const plain = await startServer(t, services, { http });
  const secure = await startServer(t, services, { http, tls, redirect: httpsRedirect() });

  for (const grpcWeb of [false, true]) {
    assert.deepEqual(await startClient(t, plain.address, { grpcWeb }).service(VERSION).version(), {
      Version: 'v1',
    });
    const address = `localhost:${secure.port}`;
    const trusting = startClient(t, address, { grpcWeb, tls: { ca: tls.cert } });
    assert.deepEqual(await trusting.service(VERSION).version(), { Version: 'v1' });
    const insecure = startClient(t, address, { grpcWeb, tls: { rejectUnauthorized: false } });
    assert.deepEqual(await insecure.service(VERSION).version(), { Version: 'v1' });
    await assert.rejects(startClient(t, address, { grpcWeb, tls: {} }).service(VERSION).version(), {
      status: Status.Unavailable,
      message: /signed by unknown authority|self-signed/,
    });
    // The redirect to the encrypted port is an error for gRPC-Web, as in the original.
    const status = grpcWeb ? Status.Unknown : Status.Unavailable;
    await assert.rejects(startClient(t, address, { grpcWeb }).service(VERSION).version(), { status });
  }
  assert.match(await talk(connect(plain.port), GET), /^HTTP\/1.1 200 OK\r\n[\s\S]*hello\n$/);
  const redirected = await talk(connect(secure.port), GET.replace('/ ', '/a?b=c '));
  assert.match(
    redirected,
    /^HTTP\/1.1 307 Temporary Redirect\r\n[\s\S]*location: https:\/\/localhost\/a\?b=c\r\n/i,
  );
  const overTls = (options: object) =>
    connectTls({ port: secure.port, ca: tls.cert, servername: 'localhost', ...options });
  assert.match(await talk(overTls({}), GET), /hello/);
  assert.match(await talk(overTls({ ALPNProtocols: ['h2', 'http/1.1'] }), GET), /hello/);
  const onlyH2 = overTls({ ALPNProtocols: ['h2'] });
  await once(onlyH2, 'secureConnect');
  assert.equal(onlyH2.alpnProtocol, 'h2');
  onlyH2.destroy();
});

test('a server that is only for gRPC', async (t) => {
  const [own, other, login] = [
    createCertificate('localhost'),
    createCertificate('localhost'),
    createCertificate('jane'),
  ];
  const tls = { ...own, ca: login.cert, requestCert: true, rejectUnauthorized: true };
  const server = new RpcServer({ dispatcher: new Dispatcher({ services }), tls });
  t.after(() => server.close(100));
  const directory = mkdtempSync(join(tmpdir(), 'rpc-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'socket');
  assert.equal(await server.listen({ path }), path);
  const version = (options: object) =>
    startClient(t, `unix://${path}`, { tls: { servername: 'localhost', ca: own.cert, ...options } })
      .service(VERSION)
      .version();

  assert.deepEqual(await version(login), { Version: 'v1' });
  await assert.rejects(version({}), { status: Status.Unavailable });
  await assert.rejects(version(other), { status: Status.Unavailable });
  assert.equal(await talk(connect({ path }), GET), '');
  assert.doesNotMatch(
    await talk(connectTls({ path, ...login, ca: own.cert, servername: 'localhost' }), GET),
    /HTTP/,
  );

  server.setCertificate({ ...other, ca: login.cert });
  await assert.rejects(version(login), { status: Status.Unavailable });
  assert.deepEqual(await version({ ...login, ca: other.cert }), { Version: 'v1' });
});

test('a client that renews its certificate', async (t) => {
  const [own, login] = [createCertificate('localhost'), createCertificate('jane')];
  const tls = { ...own, ca: login.cert, requestCert: true, rejectUnauthorized: true };
  const { port } = await startServer(t, services, { tls });
  let key: object = {};
  let reads = 0;
  const client = startClient(t, `localhost:${port}`, {
    tls: async () => {
      reads += 1;
      return { ca: own.cert, ...key };
    },
  });
  await assert.rejects(client.service(VERSION).version(), { status: Status.Unavailable });
  key = login;
  const failed = reads;
  assert.deepEqual(await client.service(VERSION).version(), { Version: 'v1' });
  assert.deepEqual(await client.service(VERSION).version(), { Version: 'v1' });
  assert.equal(reads, failed + 1, 'both calls share a connection');

  const broken = startClient(t, `localhost:${port}`, {
    tls: () => {
      throw new Error('cannot read the key');
    },
  });
  await assert.rejects(broken.service(VERSION).version(), {
    status: Status.Unavailable,
    message: /cannot read the key/,
  });
});

test('a time limit for each attempt', async (t) => {
  let calls = 0;
  const slow = {
    [VERSION]: {
      version: async () => {
        calls += 1;
        if (calls < 3) await sleep(1000);
        return { Version: 'v1' };
      },
    },
  };
  const { address } = await startServer(t, slow);
  const version = (options: object) => startClient(t, address, options).service(VERSION).version();
  await assert.rejects(version({ timeoutMs: 50 }), { status: Status.DeadlineExceeded });
  assert.equal(calls, 1);
  await assert.rejects(
    startClient(t, address, { timeoutMs: 60_000 }).service(VERSION).version({ timeoutMs: 50 }),
    { status: Status.DeadlineExceeded },
    'the limit of a call comes first',
  );
  assert.deepEqual(await version({ timeoutMs: 1000 }), { Version: 'v1' });
});

test('switching the protocol', async (t) => {
  const http: HttpHandler = (request, response) => {
    if (request.url === '/no') return respondText(response, 403, 'no');
    if (request.url === '/throw') throw new Error('broken');
    assert.equal(isUpgrade(response), request.headers.upgrade === 'websocket');
    if (!isUpgrade(response)) return respondText(response, 200, 'ordinary');
    const { socket, head } = hijack(response);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n\r\ngot ${head}`);
    socket.pipe(socket);
    return undefined;
  };
  const { port } = await startServer(t, services, { http });
  const upgrade = (path: string, protocol = 'websocket') =>
    `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`;
  const socket = connect(port);
  const answer = talk(socket, `${upgrade('/')}head`, ' body');
  await sleep(100);
  socket.end();
  assert.equal(await answer, 'HTTP/1.1 101 Switching Protocols\r\n\r\ngot head body');
  assert.match(await talk(connect(port), upgrade('/no')), /^HTTP\/1.1 403 [\s\S]*no\n$/);
  assert.match(
    await talk(connect(port), upgrade('/throw')),
    /^HTTP\/1.1 500 [\s\S]*Internal Server Error\n$/,
  );
  const h2c = connect(port);
  const ordinary = talk(h2c, upgrade('/', 'h2c'));
  await sleep(100);
  h2c.end();
  assert.match(await ordinary, /^HTTP\/1.1 200 [\s\S]*ordinary\n$/);
});

/** Opens a connection and resets it after it has sent something. */
async function resetAfter(socket: Socket, ...chunks: (string | Buffer)[]): Promise<void> {
  socket.on('error', () => {});
  if (socket.connecting) await once(socket, 'connect');
  for (const chunk of chunks) socket.write(chunk);
  if (chunks.length % 2 === 1) await sleep(1);
  if (socket instanceof TLSSocket) socket.destroy();
  else socket.resetAndDestroy();
}

/** The start of an HTTP/2 connection, and frames. */
const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
function frame(type: number, flags: number, stream: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head[3] = type;
  head[4] = flags;
  head.writeUInt32BE(stream, 5);
  return Buffer.concat([head, payload]);
}
const SETTINGS = frame(4, 0, 0, Buffer.alloc(0));

/** Closes a server that must not have any open connection. */
async function closeUnused(server: RpcServer): Promise<void> {
  const start = performance.now();
  await server.close(5000);
  // Requests that are not complete get one second.
  assert.ok(performance.now() - start < 2500, 'connections are still open');
}

test('clients that send garbage or vanish', async (t) => {
  const tls = createCertificate('localhost');
  const http: HttpHandler = async (request, response) => {
    for await (const _ of request);
    if (!isUpgrade(response)) return respondText(response, 200, 'hello');
    const { socket } = hijack(response);
    if (socket.readableEnded) socket.end();
    else socket.on('end', () => socket.end()).resume();
    return undefined;
  };
  const plain = await startServer(t, services, { http });
  const secure = await startServer(t, services, { http, tls, redirect: httpsRedirect() });
  const upgrade = 'GET / HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
  const call = frame(1, 4, 1, Buffer.from([0x83, 0x86, 0x84, 0x41, 0x01, 0x61]));
  const starts: (string | Buffer)[][] = [
    [],
    ['G'],
    ['PR'],
    ['PRI'],
    [PREFACE.subarray(0, 20)],
    [PREFACE],
    [PREFACE, SETTINGS],
    [PREFACE, SETTINGS, frame(6, 0, 0, Buffer.alloc(3))],
    [PREFACE, SETTINGS, frame(1, 4, 1, Buffer.from('garbage'))],
    [PREFACE, SETTINGS, frame(1, 0, 1, Buffer.alloc(0))],
    [PREFACE, SETTINGS, call],
    [PREFACE, SETTINGS, call, frame(0, 0, 1, Buffer.from([0, 0, 0]))],
    [PREFACE, SETTINGS, call, frame(0, 1, 1, Buffer.from([0, 255, 255, 255, 255]))],
    ['\x00\x01\x02\x03\x04'],
    ['\x16\x03\x01'],
    ['\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03'],
    ['GET / HTTP/1.1\r\n'],
    ['GET / HTTP/1.1\r\nHost: a\r\n\r\n'],
    ['POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\nabc'],
    ['POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n'],
    [upgrade],
    [upgrade, 'x'],
    [upgrade.slice(0, -2)],
  ];
  for (const { port } of [plain, secure])
    for (const chunks of starts) {
      await resetAfter(connect(port), ...chunks);
      // Node never sends the end of a client that ends before it has reached one of several addresses.
      const polite = connect(port, '127.0.0.1');
      polite.on('error', () => {});
      for (const chunk of chunks) polite.write(chunk);
      polite.end();
      polite.resume();
    }
  for (const chunks of starts) {
    const options = { port: secure.port, rejectUnauthorized: false };
    const socket = connectTls(options);
    await resetAfter(socket, ...chunks);
    const late = connectTls(options);
    late.on('error', () => {});
    await once(late, 'secureConnect');
    await resetAfter(late, ...chunks);
  }
  for (const { server, port } of [plain, secure]) {
    assert.match(await talk(connect(port), GET), /^HTTP\/1.1 (200|307)/);
    await closeUnused(server);
  }
});

test('closes in time at any moment of a new connection', async (t) => {
  const tls = createCertificate('localhost');
  const starts = [Buffer.concat([PREFACE, SETTINGS]), 'PRI', 'GET / HTTP/1.1\r\n', ''];
  const closeAfter = async (turns: number, start: string | Buffer, isSecure: boolean): Promise<void> => {
    const { server, port } = await startServer(t, services, isSecure ? { tls } : {});
    const address = { port, host: '127.0.0.1' };
    const socket = isSecure ? connectTls({ ...address, rejectUnauthorized: false }) : connect(address);
    socket.on('error', () => {});
    if (start.length > 0) socket.write(start);
    socket.resume();
    await once(socket, isSecure ? 'secureConnect' : 'connect');
    for (let turn = 0; turn < turns; turn++) await nextTurn();
    await closeUnused(server);
    socket.destroy();
  };
  for (const isSecure of [false, true])
    for (const start of starts)
      await Promise.all(Array.from({ length: 8 }, (_, turns) => closeAfter(turns, start, isSecure)));
});

/** An endless log that counts what it sends. */
function endlessLog() {
  const counts = { sent: 0, ended: 0 };
  const content = 'x'.repeat(100_000);
  const service = partly(APPLICATION, {
    async *podLogs() {
      try {
        for (;;) {
          counts.sent++;
          yield { content, timeStamp: TIME, last: false, timeStampStr: '', podName: '' };
        }
      } finally {
        counts.ended++;
      }
    },
  });
  return { counts, services: { [APPLICATION]: service } };
}

/** Checks that a service does not produce more than what fits into the buffers. */
async function assertWaits(counts: { sent: number }): Promise<void> {
  await sleep(300);
  const before = counts.sent;
  await sleep(200);
  assert.equal(counts.sent, before, 'the server waits');
  assert.ok(before > 0 && before < 1000, `${before} messages`);
}

test('HTTP clients that do not read', async (t) => {
  const { counts, services } = endlessLog();
  const dispatcher = new Dispatcher({ services });
  const { http } = apiHandlers({ dispatcher, gzip: true });
  const { port, server } = await startServer(t, services, { http });
  const get = (path: string, headers = '') => `GET /api/v1/${path} HTTP/1.1\r\nHost: a\r\n${headers}\r\n`;
  const requests = [
    get('applications/a/logs'),
    get('applications/a/logs', 'Accept: text/event-stream\r\n'),
    get('applications/a/logs?download=true&namespace=a&podName=a&container=a'),
    'POST /application.ApplicationService/PodLogs HTTP/1.1\r\nHost: a\r\n' +
      'Content-Type: application/grpc-web+proto\r\nContent-Length: 8\r\n\r\n\0\0\0\0\x03\n\x01a',
  ];
  const sockets = requests.map((request) => {
    const socket = connect(port);
    socket.on('error', () => {});
    socket.pause();
    socket.write(request);
    return socket;
  });
  await assertWaits(counts);
  sockets.forEach((socket, i) => void (i % 2 === 0 ? socket.resetAndDestroy() : socket.destroy()));
  await until(() => counts.ended === requests.length, 'all streams have ended');
  await closeUnused(server);
});

test('gRPC clients that do not read', async (t) => {
  const { counts, services } = endlessLog();
  const { port, server } = await startServer(t, services);
  const session = connectHttp2(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  const headers = { ':method': 'POST', 'content-type': 'application/grpc', te: 'trailers' };
  for (let i = 0; i < 20; i++) {
    const stream = session.request({ ...headers, ':path': `/${APPLICATION}/PodLogs` });
    stream.on('error', () => {});
    stream.end(Buffer.from([0, 0, 0, 0, 3, 10, 1, 97]));
  }
  await assertWaits(counts);
  session.destroy();
  await until(() => counts.ended === 20, 'all streams have ended');
  await closeUnused(server);
});

test('too many pings', async (t) => {
  const { port, server } = await startServer(t, services);
  const session = connectHttp2(`http://127.0.0.1:${port}`);
  const ends: unknown[] = [];
  session.on('error', () => {});
  session.on('goaway', (code, _last, data) => ends.push(code, String(data)));
  await once(session, 'connect');
  for (let i = 0; i < 6; i++) session.ping(() => {});
  await until(() => session.destroyed, 'the connection is closed');
  assert.deepEqual(ends, [constants.NGHTTP2_ENHANCE_YOUR_CALM, 'too_many_pings']);
  await closeUnused(server);
});

test('requests that are not valid gRPC', async (t) => {
  const { port } = await startServer(t, services, { maxMessageSize: 1000 });
  const session = connectHttp2(`http://127.0.0.1:${port}`);
  t.after(() => session.destroy());
  const message = (flag: number, content: Buffer): Buffer => {
    const head = Buffer.alloc(5);
    head[0] = flag;
    head.writeUInt32BE(content.length, 1);
    return Buffer.concat([head, content]);
  };
  const ask = async (headers: object, body: Buffer = message(0, Buffer.alloc(0))): Promise<unknown[]> => {
    const all = {
      ':method': 'POST',
      ':path': `/${VERSION}/Version`,
      'content-type': 'application/grpc',
      ...headers,
    };
    const stream = session.request(all, { endStream: false });
    const answer: Record<string, unknown> = {};
    stream.on('response', (first) => Object.assign(answer, first));
    stream.on('trailers', (last) => Object.assign(answer, last));
    stream.resume();
    stream.end(body);
    await once(stream, 'close');
    return [
      answer[':status'],
      Number(answer['grpc-status']),
      decodeURIComponent(String(answer['grpc-message'])),
    ];
  };
  const { InvalidArgument, Internal, Unimplemented, ResourceExhausted, DeadlineExceeded, OK } = Status;
  const zip = { 'grpc-encoding': 'gzip' };
  assert.deepEqual(await ask({}), [200, OK, '']);
  assert.deepEqual(await ask({ 'content-type': 'application/grpc+proto' }), [200, OK, '']);
  assert.deepEqual(await ask(zip, message(1, gzipSync(''))), [200, OK, '']);
  assert.deepEqual(await ask({ 'content-type': 'text/plain' }), [
    415,
    InvalidArgument,
    'invalid gRPC request content-type "text/plain"',
  ]);
  assert.deepEqual(await ask({ ':method': 'GET' }), [
    405,
    Internal,
    'Received a HEADERS frame with :method "GET" which should be POST',
  ]);
  assert.deepEqual(await ask({ ':path': '/nothing' }), [
    200,
    Unimplemented,
    'malformed method name: "/nothing"',
  ]);
  assert.deepEqual(await ask({ ':path': '/a.B/C' }), [200, Unimplemented, 'unknown service a.B']);
  assert.deepEqual(await ask({ ':path': `/${VERSION}/C` }), [
    200,
    Unimplemented,
    `unknown method C for service ${VERSION}`,
  ]);
  assert.deepEqual(await ask({ 'grpc-timeout': '5X' }), [
    400,
    Internal,
    'malformed grpc-timeout: transport: timeout unit is not recognized: "5X"',
  ]);
  assert.deepEqual(await ask({ 'grpc-timeout': '0n' }), [200, DeadlineExceeded, 'context deadline exceeded']);
  assert.deepEqual(await ask({ 'grpc-encoding': 'br' }, message(1, Buffer.from('x'))), [
    200,
    Unimplemented,
    'grpc: Decompressor is not installed for grpc-encoding "br"',
  ]);
  assert.deepEqual((await ask({}, message(0, Buffer.alloc(1001)))).slice(0, 2), [200, ResourceExhausted]);
  assert.deepEqual((await ask(zip, message(1, gzipSync(Buffer.alloc(5000))))).slice(0, 2), [
    200,
    ResourceExhausted,
  ]);
  assert.deepEqual((await ask(zip, message(1, Buffer.from('no gzip')))).slice(0, 2), [200, Internal]);
  assert.deepEqual((await ask({}, message(0, Buffer.alloc(9)).subarray(0, 8))).slice(0, 2), [200, Internal]);
  assert.deepEqual((await ask({}, Buffer.alloc(0))).slice(0, 2), [200, Internal]);
});

test('closing does not wait for a client that leaves at the same moment', async (t) => {
  for (let delay = 0; delay < 10; delay++) {
    const { address, server } = await startServer(t, { [VERSION]: { version: async () => ({}) } });
    const client = startClient(t, address);
    await client.service(VERSION).version();
    const left = client.close();
    for (let i = 0; i < delay; i++) await new Promise((resolve) => setImmediate(resolve));
    await Promise.all([left, server.close(0)]);
  }
});

test('closing waits for the running calls', async (t) => {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let isAborted = false;
  const { address, port, server } = await startServer(t, {
    [VERSION]: {
      async version() {
        await released;
        return { Version: 'late' };
      },
    },
    [APPLICATION]: partly(APPLICATION, {
      async *podLogs(_request, { signal }) {
        yield { content: 'a', timeStamp: TIME, last: false, timeStampStr: '', podName: '' };
        await once(signal, 'abort');
        isAborted = true;
      },
    }),
  });
  const running = startClient(t, address).service(VERSION).version();
  const web = startClient(t, address, { grpcWeb: true }).service(VERSION).version();
  const idle = connect(port);
  idle.on('error', () => {});
  await sleep(100);
  const closing = server.close(400);
  await assert.rejects(startClient(t, address).service(VERSION).version(), { status: Status.Unavailable });
  release();
  assert.deepEqual(await Promise.all([running, web]), [{ Version: 'late' }, { Version: 'late' }]);
  await closing;

  const second = await startServer(t, {
    [APPLICATION]: partly(APPLICATION, {
      async *podLogs(_request, { signal }) {
        yield { content: 'a', timeStamp: TIME, last: false, timeStampStr: '', podName: '' };
        await once(signal, 'abort');
        isAborted = true;
      },
    }),
  });
  const logs = collect(startClient(t, second.address).service(APPLICATION).podLogs({ name: 'a' }));
  await sleep(100);
  await Promise.all([second.server.close(100), assert.rejects(logs)]);
  await until(() => isAborted, 'the service has noticed');
});

test('unfinished requests and handshakes do not delay closing', async (t) => {
  const tls = createCertificate('localhost');
  let release = (): void => {};
  let wait: Promise<void> | undefined;
  const http: HttpHandler = async (request, response) => {
    if (request.url === '/slow') await wait;
    respondText(response, 200, 'hello');
  };
  for (const options of [{ http }, { http, tls }]) {
    wait = new Promise((resolve) => {
      release = resolve;
    });
    const { server, port } = await startServer(t, services, options);
    const open = async (...chunks: string[]): Promise<Socket> => {
      const socket = 'tls' in options ? connectTls({ port, rejectUnauthorized: false }) : connect(port);
      socket.on('error', () => {});
      await once(socket, 'tls' in options ? 'secureConnect' : 'connect');
      for (const chunk of chunks) {
        socket.write(chunk);
        await sleep(50);
      }
      return socket;
    };
    const raw = connect(port);
    raw.on('error', () => {});
    raw.write('\x16\x03\x01');
    const next = 'GET / HTTP/1.1\r\n';
    const sockets = [await open(next), await open(next, 'Host: a\r\n\r\n', next)];
    const busy = await open('GET /slow HTTP/1.1\r\nHost: a\r\n\r\n');
    const answer = text(busy);

    const start = performance.now();
    const closing = server.close(8000);
    const others = [raw, ...sockets].map(
      async (socket) => socket.destroyed || once(socket.resume(), 'close'),
    );
    await Promise.all(others);
    const passed = performance.now() - start;
    assert.ok(passed < 3000, `closed after ${passed} ms`);
    assert.equal(busy.destroyed, false);
    release();
    assert.match(await answer, /^HTTP\/1.1 200 OK[\s\S]*hello\n$/);
    await closing;
  }
});
