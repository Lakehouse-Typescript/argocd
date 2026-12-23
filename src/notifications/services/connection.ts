/** TCP connections for protocols that talk in lines. */
import { once } from 'node:events';
import { isIP, type Socket } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { throwIfAborted } from '../../async.ts';
import { type Endpoint, openConnection, startTls } from '../../cluster/proxy.ts';
import { ArgoError } from '../../errors.ts';

const MAX_LINE_BYTES = 1024 * 1024;
/** The original waits forever for an answer. */
const ANSWER_TIMEOUT_MS = 60_000;

/** The other side closed the connection. */
export class ConnectionClosedError extends ArgoError {
  constructor(cause?: unknown) {
    super('UNAVAILABLE', 'EOF', { cause });
  }
}

/** A connection that is read line by line. */
export class LineConnection implements Disposable {
  #socket: Socket;
  readonly #signal: AbortSignal;
  #received = Buffer.alloc(0);

  private constructor(socket: Socket, signal: AbortSignal) {
    this.#socket = socket;
    this.#signal = signal;
    this.#watch();
  }

  /** Connects to a server without a proxy. The connection ends when `signal` aborts. */
  static async open(endpoint: Endpoint, timeoutMs: number, signal: AbortSignal): Promise<LineConnection> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    return new LineConnection(await openConnection(endpoint, undefined, limited), signal);
  }

  /** Continues with TLS. What the server sent before is dropped, as anybody could have written it. */
  async secure(host: string, options: ConnectionOptions): Promise<void> {
    this.#received = Buffer.alloc(0);
    const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(ANSWER_TIMEOUT_MS)]);
    const servername = isIP(host) === 0 ? host : '';
    this.#socket = await startTls(this.#socket, { ...options, host, servername }, signal);
    this.#watch();
  }

  /** The next line without its end. Throws a {@link ConnectionClosedError} when there is none. */
  async readLine(): Promise<string> {
    for (;;) {
      const end = this.#received.indexOf('\n');
      if (end !== -1) {
        const line = this.#received.subarray(0, end).toString('utf8');
        this.#received = this.#received.subarray(end + 1);
        return line.replace(/\r$/, '');
      }
      if (this.#received.length > MAX_LINE_BYTES) {
        throw new ArgoError('FAILED_PRECONDITION', 'the answer of the server is too long');
      }
      this.#received = Buffer.concat([this.#received, await this.#read()]);
    }
  }

  /** Writes text. A failure shows when the answer is read. */
  write(text: string): void {
    this.#socket.write(text);
  }

  /** Sends what was written and closes the connection. */
  async end(): Promise<void> {
    const closed = once(this.#socket, 'close', { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });
    this.#socket.end().resume();
    await closed;
  }

  [Symbol.dispose](): void {
    this.#socket.destroy();
  }

  /** Errors between two reads must not be unhandled; the next read notices that the connection is closed. */
  #watch(): void {
    this.#socket.on('error', () => undefined);
  }

  async #read(): Promise<Buffer> {
    const socket = this.#socket;
    const done = new AbortController();
    const timeout = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
    const signal = AbortSignal.any([done.signal, this.#signal, timeout]);
    try {
      for (;;) {
        const chunk: unknown = socket.read();
        if (Buffer.isBuffer(chunk)) return chunk;
        if (socket.readableEnded || socket.destroyed) throw new ConnectionClosedError(socket.errored);
        await Promise.race(['readable', 'end', 'close'].map((event) => once(socket, event, { signal })));
      }
    } catch (error) {
      throwIfAborted(this.#signal);
      if (timeout.aborted) throw new ArgoError('TIMEOUT', 'the server does not answer', { cause: error });
      throw error;
    } finally {
      done.abort();
    }
  }
}
