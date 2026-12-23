/** A cluster with one pod whose shells are played by the tests. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { type WebSocket, WebSocketServer } from 'ws';
import type { KubernetesObject } from '../../../src/kube/types.ts';

const CHANNEL = { stdin: 0, stdout: 1, error: 3, resize: 4, close: 255 };

/** The end of a command, as the user sees it in the terminal. */
class Process {
  readonly #socket: WebSocket;
  isRunning = true;
  input = '';

  constructor(socket: WebSocket) {
    this.#socket = socket;
  }

  print(text: string | Uint8Array): Promise<void> {
    const data = Buffer.concat([Buffer.from([CHANNEL.stdout]), Buffer.from(text as string)]);
    return new Promise((resolve) => this.#socket.send(data, () => resolve()));
  }

  /** Ends the command with a code, or with the message of an error. */
  exit(result: number | string): void {
    if (!this.isRunning) return;
    this.isRunning = false;
    const status =
      result === 0
        ? { metadata: {}, status: 'Success' }
        : typeof result === 'string'
          ? { metadata: {}, status: 'Failure', message: result, reason: 'InternalError', code: 500 }
          : {
              metadata: {},
              status: 'Failure',
              message: `command terminated with non-zero exit code: exit status ${result}`,
              reason: 'NonZeroExitCode',
              details: { causes: [{ reason: 'ExitCode', message: String(result) }] },
            };
    this.#socket.send(Buffer.concat([Buffer.from([CHANNEL.error]), Buffer.from(JSON.stringify(status))]));
    this.#socket.close(1000);
  }

  /** Breaks the connection. */
  crash(): void {
    this.isRunning = false;
    this.#socket.terminate();
  }
}

/** A shell that repeats what it gets, and understands a few commands. Line by line, like a terminal. */
async function shell(process: Process, line: string): Promise<void> {
  const [command = '', argument = ''] = line.split(' ');
  if (command === 'exit') process.exit(Number(argument));
  else if (command === 'crash') process.crash();
  else if (command === 'flood') {
    const part = 'x'.repeat(65_536);
    for (let i = 0; i < Number(argument) && process.isRunning; i++) await process.print(part);
    await process.print('done');
  } else if (command === 'binary') await process.print(Buffer.from([0xe2, 0x82, 0xac, 0xff, 0x00, 0x07]));
  else await process.print(`[${line}]`);
}

/** The containers of the pod `web-1-a`. */
export interface Containers {
  /** Address of the cluster. */
  readonly url: string;
  /** What happened: started commands, their input and the sizes of the terminal. */
  readonly events: string[];
  /** Number of commands that are running. */
  running(): number;
}

const POD: KubernetesObject = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: 'web-1-a', namespace: 'guestbook' },
  status: {
    containerStatuses: [
      { name: 'web', state: { running: { startedAt: '2024-01-01T00:00:00Z' } } },
      { name: 'stopped', state: { terminated: { exitCode: 1 } } },
      { name: 'odd', state: {} },
    ],
    initContainerStatuses: [{ name: 'setup', state: { running: {} } }],
  },
};

/** Starts the cluster. There is a shell `sh` in the containers; `bash` is missing and `broken` always fails. */
export async function startContainers(t: TestContext): Promise<Containers> {
  const events: string[] = [];
  const running = new Set<Process>();
  const sockets = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => [...protocols].find((name) => /^v[45]\.channel/.test(name)) ?? false,
  });
  const server = createServer((request, response) => {
    const isPod = request.url === '/api/v1/namespaces/guestbook/pods/web-1-a';
    const body = JSON.stringify(
      isPod ? POD : { kind: 'Status', apiVersion: 'v1', status: 'Failure', reason: 'NotFound', code: 404 },
    );
    response.writeHead(isPod ? 200 : 404, { 'content-type': 'application/json' }).end(body);
  });
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => undefined);
    const query = new URL(request.url ?? '', 'http://localhost').searchParams;
    const command = query.getAll('command').join(' ');
    events.push(`${query.get('container')}: ${command} tty=${query.get('tty')}`);
    sockets.handleUpgrade(request, socket, head, (connection) => {
      const process = new Process(connection);
      running.add(process);
      // It takes a moment to start a command.
      setTimeout(() => {
        if (command === 'bash') process.exit('exec: "bash": executable file not found in $PATH');
        else if (command === 'broken') process.exit(1);
        else void process.print(`${command}$ `);
      }, 10);
      connection.on('error', () => undefined);
      connection.on('close', () => {
        process.isRunning = false;
        running.delete(process);
      });
      connection.on('message', (data: Buffer) => {
        const text = data.subarray(1).toString('utf8');
        if (data[0] === CHANNEL.resize) events.push(`size ${text.trim()}`);
        if (data[0] !== CHANNEL.stdin) return;
        process.input += text;
        if (text.includes('\u0004')) {
          events.push('end of input');
          process.exit(0);
        }
        const lines = process.input.split('\n');
        process.input = lines.pop() ?? '';
        for (const line of lines) {
          events.push(line);
          void shell(process, line);
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, events, running: () => running.size };
}
