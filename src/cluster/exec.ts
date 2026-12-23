/** Commands in containers, over the WebSocket protocol of the API server. */
import { PassThrough, type Readable, Writable } from 'node:stream';
import { WebSocket } from 'ws';
import { ArgoError, errorMessage } from '../errors.ts';
import { getArray, getPath, getString, parseJson } from '../json/index.ts';
import { errorFromResponse } from './api-error.ts';
import type { Transport } from './transport.ts';

/** What to run and where. */
export interface ExecOptions {
  /** Needed only for pods with several containers. */
  container?: string;
  command: readonly string[];
  stdin?: boolean;
  /** Gives the command a terminal. Its error output then arrives in `stdout`. */
  tty?: boolean;
  /** Ends the session. */
  signal?: AbortSignal | undefined;
}

/** A running command. */
export interface ExecSession extends AsyncDisposable {
  /** Input of the command. Ending it closes the input, if the server supports that (Kubernetes 1.30 and later). */
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Exit code of the command. Rejects when it could not be started or the connection broke. */
  readonly exitCode: Promise<number>;
  /** Tells a command with a terminal the size of the window. */
  resize(columns: number, rows: number): void;
  /** Ends the session without waiting for the command. */
  close(): void;
}

const PROTOCOLS = ['v5.channel.k8s.io', 'v4.channel.k8s.io'];
const CHANNEL = { stdin: 0, stdout: 1, stderr: 2, error: 3, resize: 4, close: 255 };
/** How often to check that the server still answers, and when to give up; the values of kubectl. */
const PING_INTERVAL = 5000;
const PING_TIMEOUT = 60_000;

/** Starts a command in a container and resolves once the connection is there. */
export async function openExec(
  transport: Transport,
  headers: Record<string, string | string[]>,
  namespace: string,
  pod: string,
  options: ExecOptions,
): Promise<ExecSession> {
  const query = new URLSearchParams();
  for (const part of options.command) query.append('command', part);
  if (options.container) query.set('container', options.container);
  if (options.stdin) query.set('stdin', 'true');
  query.set('stdout', 'true');
  if (options.tty) query.set('tty', 'true');
  else query.set('stderr', 'true');
  const path = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/exec`;
  return openSession(transport, headers, path, query, pod, options.signal);
}

async function openSession(
  transport: Transport,
  headers: Record<string, string | string[]>,
  path: string,
  query: URLSearchParams,
  pod: string,
  signal: AbortSignal | undefined,
): Promise<Session> {
  const { agent, credentials } = await transport.prepare();
  const url = transport.url(path, query);
  // The agent does the encryption, so the WebSocket library must not add its own.
  url.protocol = 'ws:';
  const socket = new WebSocket(url, PROTOCOLS, {
    agent,
    headers: {
      ...headers,
      Host: transport.server.host,
      ...(credentials.authorization === undefined ? {} : { Authorization: credentials.authorization }),
    },
    perMessageDeflate: false,
  });
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ArgoError('ABORTED', 'operation was aborted', { cause: signal?.reason }));
      socket.terminate();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const settle = (): void => signal?.removeEventListener('abort', onAbort);
    socket.once('open', () => {
      settle();
      // Not later, since output can arrive together with the answer that opens the connection.
      resolve(new Session(socket, signal));
    });
    socket.once('error', (error) => {
      settle();
      reject(new ArgoError('UNAVAILABLE', `error dialing backend: ${error.message}`, { cause: error }));
    });
    socket.once('unexpected-response', (request, response) => {
      settle();
      let body = '';
      response.setEncoding('utf8').on('data', (chunk: string) => {
        if (body.length < 65_536) body += chunk;
      });
      response.once('close', () => {
        const status = response.statusCode ?? 0;
        if (status === 401) transport.rejected(credentials);
        const target = { method: 'GET', group: '', resource: 'pods', name: pod };
        reject(errorFromResponse(target, status, response.headers['content-type'] ?? '', body, 0));
        request.destroy();
      });
    });
  });
}

class Session implements ExecSession {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly exitCode: Promise<number>;
  readonly #socket: WebSocket;
  readonly #signal: AbortSignal | undefined;
  readonly #pings: NodeJS.Timeout;
  #lastAnswer = Date.now();
  #result: number | ArgoError | undefined;

  constructor(socket: WebSocket, signal: AbortSignal | undefined) {
    this.#socket = socket;
    this.#signal = signal;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => this.#send(CHANNEL.stdin, chunk, done),
      final: (done) => {
        if (socket.protocol === PROTOCOLS[0]) this.#send(CHANNEL.close, Buffer.from([CHANNEL.stdin]), done);
        else done();
      },
    });
    this.stdin.on('error', () => {}); // a closed session is reported by exitCode
    this.#pings = setInterval(() => this.#ping(), PING_INTERVAL);
    socket.on('pong', () => {
      this.#lastAnswer = Date.now();
    });
    socket.on('message', (data: Buffer) => this.#receive(data));
    signal?.addEventListener('abort', this.#onAbort, { once: true });
    if (signal?.aborted) this.#onAbort();
    this.exitCode = new Promise((resolve, reject) => {
      socket.on('error', (error) => {
        this.#result ??= new ArgoError('UNAVAILABLE', errorMessage(error), { cause: error });
      });
      socket.once('close', () => {
        this.#finish();
        const result = this.#result ?? new ArgoError('UNAVAILABLE', 'the connection to the container broke');
        if (typeof result === 'number') resolve(result);
        else reject(result);
      });
    });
    this.exitCode.catch(() => {}); // callers may only care about the output
  }

  readonly #onAbort = (): void => {
    this.#result ??= new ArgoError('ABORTED', 'operation was aborted', { cause: this.#signal?.reason });
    this.#socket.terminate();
  };

  #finish(): void {
    clearInterval(this.#pings);
    this.#signal?.removeEventListener('abort', this.#onAbort);
    this.stdout.end();
    this.stderr.end();
    this.stdin.destroy();
  }

  /** Notices a dead connection, and keeps proxies from closing a quiet one. */
  #ping(): void {
    if (Date.now() - this.#lastAnswer > PING_TIMEOUT) this.#socket.terminate();
    else if (this.#socket.readyState === WebSocket.OPEN) this.#socket.ping();
  }

  #send(channel: number, data: Uint8Array, done?: (error?: Error | null) => void): void {
    this.#socket.send(Buffer.concat([Buffer.from([channel]), data]), (error) => done?.(error));
  }

  #receive(data: Buffer): void {
    const content = data.subarray(1);
    this.#lastAnswer = Date.now();
    if (data[0] === CHANNEL.stdout) this.#write(this.stdout, content);
    else if (data[0] === CHANNEL.stderr) this.#write(this.stderr, content);
    else if (data[0] === CHANNEL.error && content.length > 0) {
      this.#result ??= parseExit(content.toString('utf8'));
      this.#socket.close(1000);
    }
  }

  #write(stream: PassThrough, content: Buffer): void {
    if (content.length === 0 || stream.destroyed || stream.write(content)) return;
    // Hold the command back until the reader has caught up.
    this.#socket.pause();
    const resume = (): void => {
      stream.off('drain', resume).off('close', resume);
      this.#socket.resume();
    };
    stream.once('drain', resume).once('close', resume);
  }

  resize(columns: number, rows: number): void {
    if (this.#socket.readyState !== WebSocket.OPEN) return;
    this.#send(CHANNEL.resize, Buffer.from(JSON.stringify({ Width: columns, Height: rows })));
  }

  close(): void {
    this.#result ??= new ArgoError('ABORTED', 'the session was closed');
    this.#socket.terminate();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.exitCode.catch(() => {});
  }
}

/** Reads the `Status` the server sends when the command has ended. */
function parseExit(text: string): number | ArgoError {
  let status: unknown;
  try {
    status = parseJson(text);
  } catch (error) {
    return new ArgoError(
      'KUBERNETES_API',
      `error stream protocol error: ${errorMessage(error)} in ${JSON.stringify(text)}`,
    );
  }
  if (getString(status, 'status') === 'Success') return 0;
  if (getString(status, 'reason') === 'NonZeroExitCode') {
    const cause = getArray(status, 'details', 'causes').find(
      (item) => getPath(item, 'reason') === 'ExitCode',
    );
    const code = getString(cause, 'message');
    if (/^\d{1,3}$/.test(code)) return Number(code);
    return new ArgoError('KUBERNETES_API', 'error stream protocol error: no ExitCode cause given');
  }
  return new ArgoError('KUBERNETES_API', getString(status, 'message') || 'unknown error');
}
