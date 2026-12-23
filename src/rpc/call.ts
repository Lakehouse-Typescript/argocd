/** What clients and services know about a call beside its messages. */
import type { Claims } from '../auth/claims.ts';
import type { JsonObject } from '../json/index.ts';
import { Metadata, type MetadataInit } from './metadata.ts';
import { RpcError, Status } from './status.ts';

/** Options of a call that a client makes. */
export interface CallOptions {
  /** Cancels the call. */
  signal?: AbortSignal;
  /** Time limit for the whole call. The server gets to know it. */
  timeoutMs?: number;
  /** Sent in addition to the metadata of the client. */
  metadata?: MetadataInit;
  /** Receives the metadata that the server sends before its first message. */
  onHeader?: (metadata: Metadata) => void;
  /** Receives the metadata that the server sends after its last message. */
  onTrailer?: (metadata: Metadata) => void;
}

/** The other end of a connection. */
export interface Peer {
  /** IP address, or empty for Unix sockets and calls inside the process. */
  readonly address: string;
  readonly port: number;
}

/** The parts of a method that do not depend on its messages. */
export interface CallMethod {
  /** Full gRPC path, such as `/version.VersionService/Version`. */
  readonly path: string;
  readonly isClientStream: boolean;
  readonly isServerStream: boolean;
}

/** A call that a server is answering. */
export class ServerCall {
  readonly method: CallMethod;
  /** The headers of the request, among them `:authority` and `user-agent`. */
  readonly metadata: Metadata;
  readonly peer: Peer;
  /** Time in milliseconds since 1970 at which the client stops waiting. */
  readonly deadline: number | undefined;
  /** Aborted when the client cancels or is gone, when the time is up, and when the server is closed. */
  readonly signal: AbortSignal;
  /** Metadata for the client. It is sent with the first message, so later changes have no effect. */
  readonly headers = new Metadata();
  /** Metadata for the client that is sent after the last message. */
  readonly trailers = new Metadata();
  /** Who calls: the claims of the user's token. Interceptors set them. */
  claims: Claims | undefined;
  /** The request; interceptors may change or replace it. Undefined when the client streams. */
  request: JsonObject | undefined;

  constructor(options: Pick<ServerCall, 'method' | 'metadata' | 'peer' | 'deadline' | 'signal'>) {
    this.method = options.method;
    this.metadata = options.metadata;
    this.peer = options.peer;
    this.deadline = options.deadline;
    this.signal = options.signal;
  }
}

/** The error of a call that was cancelled. */
export const canceled = (): RpcError => new RpcError(Status.Canceled, 'context canceled');

/** The error of a call that took too long. */
export const deadlineExceeded = (): RpcError =>
  new RpcError(Status.DeadlineExceeded, 'context deadline exceeded');

/** Longest time that a timer of Node can wait: 24.8 days. */
const MAX_TIMER = 2 ** 31 - 1;

/** The signal of one call: follows other signals and a time limit. Must be ended to release the timer. */
export class CallScope {
  readonly #controller = new AbortController();
  readonly #timer: NodeJS.Timeout | undefined;
  readonly #parent: AbortSignal | undefined;
  readonly deadline: number | undefined;

  constructor(timeoutMs?: number, parent?: AbortSignal) {
    this.#parent = parent;
    parent?.addEventListener('abort', this.#onParentAbort, { once: true });
    if (parent?.aborted) this.#onParentAbort();
    if (timeoutMs === undefined) return;
    this.deadline = Date.now() + timeoutMs;
    if (timeoutMs <= 0) this.abort(deadlineExceeded());
    else this.#timer = setTimeout(() => this.abort(deadlineExceeded()), Math.min(timeoutMs, MAX_TIMER));
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  readonly #onParentAbort = (): void => {
    const reason: unknown = this.#parent?.reason;
    this.abort(reason instanceof RpcError ? reason : canceled());
  };

  /** Aborts the call. Only the first reason counts. */
  abort(reason: RpcError): void {
    clearTimeout(this.#timer);
    if (!this.signal.aborted) this.#controller.abort(reason);
  }

  /** Releases the timer and the parent signal without aborting. */
  end(): void {
    clearTimeout(this.#timer);
    this.#parent?.removeEventListener('abort', this.#onParentAbort);
  }
}

/** Waits for `work`, but no longer than until the signal is aborted. Rejects with the reason of the signal. */
export function orAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Yields the items until the signal is aborted, and then throws its reason. Ends the source in every case. */
export async function* untilAborted<T>(signal: AbortSignal, source: AsyncIterable<T>): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let isDone = false;
  try {
    for (;;) {
      const next = await orAborted(signal, iterator.next());
      if (next.done === true) {
        isDone = true;
        return;
      }
      yield next.value;
    }
  } catch (error) {
    // A source that failed has ended; one that is only slow gets told below.
    isDone = !signal.aborted;
    throw error;
  } finally {
    // Not awaited: a generator that waits for something else ends only after that.
    if (!isDone) iterator.return?.().catch(() => {});
  }
}
