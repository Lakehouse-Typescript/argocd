/** Real and pretended Redis servers for the tests of the cache. */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { sleep } from '../../src/async.ts';

const REDIS_SERVER = '/usr/bin/redis-server';

/** Options of tests that need a real server. */
export const needsRedis = { skip: existsSync(REDIS_SERVER) ? false : `needs ${REDIS_SERVER}` };

/** Waits until something is true; fails after five seconds. */
export async function until(isDone: () => boolean | Promise<boolean>, what = 'the condition'): Promise<void> {
  const end = Date.now() + 5_000;
  while (!(await isDone())) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await sleep(5);
  }
}

/** A port that nobody uses at the moment. */
export async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** A temporary directory that is removed after the test. */
export function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'argocd-cache-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A running redis-server. */
export class RedisServer {
  readonly port: number;
  readonly address: string;
  readonly #args: string[];
  #process: ChildProcess | undefined;

  constructor(port: number, args: string[]) {
    this.port = port;
    this.address = `127.0.0.1:${port}`;
    this.#args = args;
  }

  async start(): Promise<void> {
    const child = spawn(REDIS_SERVER, this.#args, { stdio: ['ignore', 'pipe', 'inherit'] });
    this.#process = child;
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
    });
    // The second text is that of a Sentinel.
    await until(() => {
      if (child.exitCode !== null) throw new Error(`redis-server failed: ${output}`);
      return /Ready to accept connections|Sentinel ID is|\+monitor/.test(output);
    }, 'redis-server');
  }

  /** Stops the server at once, as a crash would. */
  async stop(): Promise<void> {
    const child = this.#process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  }

  /** Stops the process from doing anything, without closing its connections. */
  freeze(): void {
    this.#process?.kill('SIGSTOP');
  }

  unfreeze(): void {
    this.#process?.kill('SIGCONT');
  }
}

/** Starts a server without persistence; it is stopped after the test. */
export async function startRedis(
  t: TestContext,
  args: readonly string[] = [],
  port?: number,
): Promise<RedisServer> {
  const chosen = port ?? (await freePort());
  const plainPort = args.includes('--tls-port') ? [] : ['--port', String(chosen)];
  const directory = temporaryDirectory(t);
  const server = new RedisServer(chosen, [
    ...plainPort,
    ...['--bind', '127.0.0.1', '--save', '', '--dir', directory, '--repl-diskless-sync-delay', '0'],
    ...args,
  ]);
  t.after(() => server.stop());
  await server.start();
  return server;
}

/** Starts a Sentinel that watches the master at a port under the name `argocd`. */
export async function startSentinel(
  t: TestContext,
  masterPort: number,
  settings: readonly string[] = [],
): Promise<RedisServer> {
  const port = await freePort();
  const file = join(temporaryDirectory(t), 'sentinel.conf');
  const lines = [
    `port ${port}`,
    'bind 127.0.0.1',
    `sentinel monitor argocd 127.0.0.1 ${masterPort} 1`,
    'sentinel down-after-milliseconds argocd 500',
    'sentinel failover-timeout argocd 2000',
    ...settings,
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  const server = new RedisServer(port, [file, '--sentinel']);
  t.after(() => server.stop());
  await server.start();
  return server;
}

/** How many commands have arrived in some data. */
export const countCommands = (data: string): number => data.match(/^\*\d+\r$/gm)?.length ?? 0;

/** A server that answers each piece of data it gets as a test wants. */
export async function startFake(
  t: TestContext,
  onData: (socket: Socket, data: string, connection: number) => void,
): Promise<{ address: string; readonly connections: number }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    const connection = ++connections;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', (data) => onData(socket, data.toString(), connection));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    get connections() {
      return connections;
    },
  };
}

/** Paths of a new self-signed certificate and its key. */
export function createCertificate(t: TestContext, names: string): { cert: string; key: string } {
  const directory = temporaryDirectory(t);
  const [cert, key] = [join(directory, 'cert.pem'), join(directory, 'key.pem')];
  execFileSync(
    'openssl',
    [
      ...[
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
      ],
      ...['-keyout', key, '-out', cert, '-subj', '/CN=redis', '-addext', `subjectAltName=${names}`],
    ],
    { stdio: 'ignore' },
  );
  return { cert, key };
}
