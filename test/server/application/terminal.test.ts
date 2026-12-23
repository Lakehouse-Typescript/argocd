/** Terminals: refused requests and sessions as the original has them, and what happens when things break. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo, connect } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { sleep } from '../../../src/async.ts';
import { signToken } from '../../../src/auth/jwt.ts';
import type { ExecSession } from '../../../src/cluster/exec.ts';
import { hasPod, isContainerRunning } from '../../../src/server/application/terminal.ts';
import { type Standing, TerminalSession } from '../../../src/server/application/terminal-session.ts';
import { until } from '../../rpc/support.ts';
import { type Containers, startContainers } from './containers.ts';
import {
  accounts,
  application,
  finishRefreshes,
  guestbookObjects,
  guestbookTree,
  passwords,
  project,
} from './objects.ts';
import { cookieOf, SIGNATURE, type Step, send } from './programs.ts';
import { type ApplicationScene, type ApplicationStep, compareApplications, startScene } from './scene.ts';

/** The query for a place; an empty text leaves a parameter out. */
function query(more: Record<string, string> = {}): string {
  const place = {
    pod: 'web-1-a',
    container: 'web',
    appName: 'guestbook',
    appNamespace: 'argocd',
    projectName: 'default',
    namespace: 'guestbook',
    ...more,
  };
  return `/terminal?${new URLSearchParams(Object.entries(place).filter(([, value]) => value !== ''))}`;
}

const world = (containers?: Containers): Omit<ApplicationScene, 'steps'> => ({
  config: { ...accounts, 'exec.enabled': 'true', 'exec.shells': 'bash,sh' },
  secret: passwords,
  rbac: {
    'policy.csv': [
      'p, alice, applications, get, */*, allow',
      'p, alice, exec, create, default/guestbook, allow',
      'p, bob, applications, get, */*, allow',
    ].join('\n'),
  },
  objects: [
    ...guestbookObjects,
    project('default'),
    project('other'),
    application('guestbook', { spec: { destination: { server: '<containers>', namespace: 'guestbook' } } }),
    application('lost', { spec: { destination: { server: 'https://unknown.example.com', namespace: 'x' } } }),
    application('new', {
      status: { conditions: [{ type: 'ComparisonError', message: 'it is broken' }] },
    }),
  ],
  clusters: { containers: '<containers>' },
  control: finishRefreshes,
  prepare: (state) => state.setResourcesTree('guestbook', guestbookTree),
  places: { '<containers>': containers?.url ?? 'http://127.0.0.1:1' },
});

/** The user interface's end of a session. */
class Terminal {
  readonly socket: WebSocket;
  output = '';
  readonly codes: number[] = [];

  constructor(url: string, path: string, cookie: string) {
    this.socket = new WebSocket(url.replace('http', 'ws') + path, { headers: { cookie } });
    this.socket.on('error', () => undefined);
    this.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { operation?: string; data?: string; Code?: number };
      if (message.Code !== undefined) this.codes.push(message.Code);
      else this.output += message.data;
    });
  }

  type(data: string): void {
    this.socket.send(JSON.stringify({ operation: 'stdin', data, rows: 0, cols: 0 }));
  }

  resize(cols: number, rows: number): void {
    this.socket.send(JSON.stringify({ operation: 'resize', rows, cols }));
  }

  closed(): Promise<void> {
    return until(() => this.socket.readyState === WebSocket.CLOSED, 'the connection is closed');
  }

  /** Waits for a text in the output. */
  shows(text: string): Promise<void> {
    return until(() => this.output.includes(text), `the terminal shows ${text}, not ${this.output}`);
  }
}

test('requests that cannot get a terminal', async (t) => {
  const places: Step[] = [
    '/terminal',
    ...['pod', 'container', 'appName', 'projectName', 'namespace', 'appNamespace'].flatMap((name) => [
      query({ [name]: '' }),
      query({ [name]: 'invalid name' }),
      query({ [name]: 'delete+*+from+etcd%3b' }),
      query({ [name]: 'with.dot' }),
      query({ [name]: 'a'.repeat(70) }),
      query({ [name]: '../../secrets' }),
    ]),
    query({ appNamespace: 'elsewhere' }),
    query({ appName: 'unknown' }),
    query({ projectName: 'other' }),
    query({ projectName: 'unknown' }),
    query({ appName: 'lost' }),
    query({ appName: 'new' }),
    query({ pod: 'web-2' }),
    query({ pod: 'web', namespace: 'guestbook' }),
    query({ pod: 'web-1-b' }),
    query({ container: 'unknown' }),
    query({ container: 'stopped' }),
    query({ container: 'odd' }),
    query(),
  ].map((path) => ({ path }));
  const steps = [
    ...['admin:login', 'alice:login', 'bob:login'].flatMap((cookie) =>
      places.map((step) => ({ ...step, cookie })),
    ),
    { path: query() },
    { path: query(), headers: { cookie: 'argocd.token=x' } },
    { path: query(), as: 'admin:login' },
    { path: query({ pod: '' }), cookie: 'admin:login', method: 'POST' },
  ];
  await compareApplications(t, 'terminal-refused', { ...world(await startContainers(t)), steps });
});

test('terminals that are switched off', async (t) => {
  const config = { ...accounts };
  const steps = ['admin:login', 'bob:login'].map((cookie) => ({ path: query(), cookie }));
  await compareApplications(t, 'terminal-off', { ...world(), config, steps });
});

/** The cookie of a token that ends after some seconds. */
function cookieThatEnds(seconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { subject: 'admin:login', issuedAt: now, expiresAt: now + seconds, id: 'one' };
  return `argocd.token=${signToken(claims, Buffer.from(SIGNATURE))}`;
}

/** What users see and do, with the output that they get and what the shells got. */
const sessions: Record<
  string,
  { path?: string; cookie?: () => string; run: (terminal: Terminal) => Promise<void> }
> = {
  'work with a shell': {
    path: query({ shell: 'sh' }),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.resize(120, 40);
      await sleep(100);
      terminal.type('one\n');
      await terminal.shows('[one]');
      terminal.type('tw');
      terminal.type('o \u20ac\u0000\n');
      await terminal.shows('[two');
      terminal.type('binary\n');
      await terminal.shows('\u0007');
      terminal.type('exit 0\n');
      await terminal.closed();
    },
  },
  'leave without a word': {
    path: query({ shell: 'sh', container: 'setup' }),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.socket.close();
      await terminal.closed();
    },
  },
  'a token that is almost over': {
    path: query({ shell: 'sh' }),
    cookie: () => cookieThatEnds(200),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      await until(() => terminal.codes.length > 0, 'the terminal has to connect again');
      terminal.socket.close();
      await terminal.closed();
    },
  },
  'break the connection': {
    path: query({ shell: 'sh' }),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.socket.terminate();
      await terminal.closed();
    },
  },
  'a container that breaks': {
    path: query({ shell: 'sh' }),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.type('crash\n');
      await terminal.closed();
    },
  },
  'a shell that is missing': {
    path: query({ shell: 'bash' }),
    run: (terminal) => terminal.closed(),
  },
  'the first shell that works': {
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.socket.close();
      await terminal.closed();
    },
  },
  'a shell that is not allowed': {
    path: query({ shell: 'python' }),
    run: async (terminal) => {
      await terminal.shows('sh$ ');
      terminal.socket.close();
      await terminal.closed();
    },
  },
  ...Object.fromEntries(
    [
      'x',
      '',
      '[]',
      'null',
      '{}',
      '{"operation":"stop"}',
      '{"operation":1}',
      '{"operation":"stdin","data":7}',
      '{"operation":"resize","rows":-1}',
      '{"operation":"resize","rows":65536,"cols":1}',
      '{"operation":"resize","rows":1.5,"cols":1}',
      '{"operation":"resize","rows":"9","cols":1}',
      '{"operation":"stdin","data":"a"} more',
    ].map((text) => [
      `the message ${text}`,
      {
        path: query({ shell: 'sh' }),
        run: async (terminal: Terminal) => {
          await terminal.shows('sh$ ');
          terminal.socket.send(text);
          await terminal.closed();
        },
      },
    ]),
  ),
};

test('sessions', async (t) => {
  const containers = await startContainers(t);
  const steps = Object.entries(sessions).map(
    ([path, session]): ApplicationStep => ({
      path,
      call: async (_, places) => {
        containers.events.length = 0;
        const terminal = new Terminal(
          places['<server>'] ?? '',
          session.path ?? query(),
          session.cookie?.() ?? cookieOf('admin:login'),
        );
        await session.run(terminal);
        await until(() => containers.running() === 0, 'the shells end');
        return { output: terminal.output, codes: terminal.codes, events: [...containers.events] };
      },
    }),
  );
  await compareApplications(t, 'terminal-sessions', { ...world(containers), steps });
});

/** Our server with containers, and a way to work in them. */
async function start(t: TestContext) {
  const containers = await startContainers(t);
  const { url, cluster } = await startScene(t, { ...world(containers), steps: [] });
  const open = async (cookie = cookieOf('alice:login')): Promise<Terminal> => {
    const terminal = new Terminal(url, query({ shell: 'sh' }), cookie);
    t.after(() => terminal.socket.terminate());
    await terminal.shows('sh$ ');
    return terminal;
  };
  return { containers, cluster, url, open };
}

test('a token that is revoked while somebody works', async (t) => {
  const { containers, open, url } = await start(t);
  const cookie = cookieThatEnds(3600);
  const terminal = await open(cookie);
  const other = await open(cookieOf('admin:login'));
  await send(url, { path: '/auth/logout', headers: { cookie } });
  terminal.type('late\n');
  await terminal.closed();
  assert.equal(terminal.output, 'sh$ \nReconnect because the token was refreshed...\n');
  assert.deepEqual(terminal.codes, [1]);
  other.type('mine\n');
  await other.shows('[mine]');
  assert.ok(!containers.events.includes('late'));
});

test('rights that are taken away while somebody works', async (t) => {
  const { cluster, containers, open } = await start(t);
  const terminal = await open();
  const rules = cluster.get('v1', 'ConfigMap', 'argocd', 'argocd-rbac-cm');
  cluster.put({ ...rules, data: { 'policy.csv': 'p, alice, applications, get, */*, allow' } });
  await sleep(200);
  terminal.type('late\n');
  await terminal.closed();
  assert.equal(terminal.output, 'sh$ Permission denied');
  assert.ok(!containers.events.includes('late'));
});

test('clients that read slowly hold the program back', async (t) => {
  const { containers, open } = await start(t);
  const terminal = await open();
  terminal.socket.pause();
  terminal.type('flood 2000\n');
  await sleep(700);
  const { arrayBuffers, heapUsed } = process.memoryUsage();
  assert.ok(arrayBuffers + heapUsed < 250e6, `${arrayBuffers + heapUsed} bytes`);
  terminal.socket.terminate();
  await until(() => containers.running() === 0, 'the shell ends');
});

test('much output arrives completely', async (t) => {
  const { open } = await start(t);
  const terminal = await open();
  terminal.type('flood 100\n');
  await terminal.shows('done');
  assert.equal(terminal.output.length, 'sh$ '.length + 100 * 65_536 + 'done'.length);
});

test('messages that are too long', async (t) => {
  const { containers, open } = await start(t);
  const terminal = await open();
  terminal.type('x'.repeat(2 << 20));
  await terminal.closed();
  await until(() => containers.running() === 0, 'the shell ends');
});

test('connections that break at any time', async (t) => {
  const { containers, open, url } = await start(t);
  const { hostname, port } = new URL(url);
  const request = [
    `GET ${query({ shell: 'sh' })} HTTP/1.1`,
    `Host: ${hostname}`,
    `Cookie: ${cookieOf('alice:login')}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    '',
    '',
  ].join('\r\n');
  const breakAfter = async (milliseconds: number, more: Buffer): Promise<void> => {
    const socket = connect(Number(port), hostname);
    socket.on('error', () => undefined);
    socket.write(request);
    socket.write(more);
    await sleep(milliseconds);
    socket.resetAndDestroy();
  };
  const frames = [
    Buffer.alloc(0),
    Buffer.from([0x81, 0x85]),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0xff, 0xff]),
    Buffer.from('GET / HTTP/1.1\r\n\r\n'),
  ];
  for (let round = 0; round < 8; round++)
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        breakAfter(round * 4 + i / 2, frames[i % frames.length] ?? Buffer.alloc(0)),
      ),
    );
  await until(() => containers.running() === 0, 'the shells end');
  const terminal = await open();
  terminal.type('still here\n');
  await terminal.shows('[still here]');
});

test('requests that are no correct WebSocket handshake', async (t) => {
  const { url } = await start(t);
  for (const headers of [
    { connection: 'upgrade', upgrade: 'websocket' },
    { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '7' },
    { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'x' },
    { connection: 'upgrade', upgrade: 'h2c' },
  ]) {
    const { status } = await send(url, { path: query({ shell: 'sh' }), cookie: 'alice:login', headers });
    assert.equal(status, 400);
  }
});

test('a quiet session ends when its user loses their rights', async (t) => {
  let standing: Standing = 'valid';
  const stdout = new PassThrough();
  const input: string[] = [];
  const stdin = new Writable({
    write: (chunk, _encoding, done) => {
      input.push(String(chunk));
      done();
    },
  });
  const exit = new Promise<number>((resolve) => stdin.once('finish', () => resolve(0)));
  const shell: ExecSession = {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: exit.finally(() => stdout.end()),
    resize: () => undefined,
    close: () => undefined,
    [Symbol.asyncDispose]: async () => undefined,
  };
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const { port } = server.address() as AddressInfo;
  const terminal = new Terminal(`http://127.0.0.1:${port}`, '/', '');
  let pings = 0;
  terminal.socket.on('ping', () => pings++);
  const [socket] = (await connected) as [WebSocket];
  const session = new TerminalSession({
    socket,
    check: async () => standing,
    start: async () => shell,
    intervalMs: 20,
  });
  const work = session.run(['sh']);
  await until(() => pings > 2, 'the connection is kept alive');
  stdout.write('tick');
  await terminal.shows('tick');
  standing = 'denied';
  await work;
  await terminal.closed();
  assert.equal(terminal.output, 'tickPermission denied');
  assert.deepEqual(input, ['\u0004']);
});

test('open terminals end when the server closes', async (t) => {
  const { url, server } = await startScene(t, { ...world(await startContainers(t)), steps: [] });
  const terminal = new Terminal(url, query({ shell: 'sh' }), await cookieOf('admin:login'));
  await terminal.shows('sh$ ');
  const start = performance.now();
  await server.close();
  await terminal.closed();
  assert.ok(performance.now() - start < 5000, 'the server does not wait for its longest time');
});

const running = { running: { startedAt: '2024-01-01T00:00:00Z' } };

test('containers that are running', () => {
  const cases: [object, string, boolean][] = [
    [{}, '', false],
    [{}, 'not-found', false],
    [{ containerStatuses: [{ name: 'test', state: running }] }, 'test', true],
    [
      {
        containerStatuses: [{ name: 'test', state: running }],
        initContainerStatuses: [{ name: 'test-init', state: running }],
      },
      'test-init',
      true,
    ],
    [{ containerStatuses: [{ name: 'test', state: {} }] }, 'test', false],
    [{ initContainerStatuses: [{ name: 'test-init', state: {} }] }, 'test-init', false],
  ];
  for (const [status, name, expected] of cases)
    assert.equal(isContainerRunning({ status }, name), expected, JSON.stringify(status));
});

test('pods of an application', () => {
  const pod = { kind: 'Pod', name: 'test-pod', namespace: 'test', uid: 'id' };
  const cases: [object | undefined, boolean][] = [
    [undefined, false],
    [pod, true],
    [{ ...pod, uid: '' }, false],
    [{ ...pod, namespace: 'test-A' }, false],
    [{ ...pod, kind: 'Deployment' }, false],
    [{ ...pod, group: 'A' }, false],
    [{ ...pod, name: 'test' }, false],
  ];
  for (const [node, expected] of cases)
    assert.equal(hasPod({ nodes: node ? [node] : [] }, 'test-pod', 'test'), expected, JSON.stringify(node));
});
