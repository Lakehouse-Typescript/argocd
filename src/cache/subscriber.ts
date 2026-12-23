/** Subscriptions to channels of Redis, all over one connection that is made again whenever it is lost. */
import { sleep } from '../async.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { RedisConnection } from './connection.ts';
import { Listeners, type PubSub } from './pub-sub.ts';

/** Finds out early that a server is gone without having said so. */
const PING_INTERVAL_MS = 3_000;
const MIN_PAUSE_MS = 100;
const MAX_PAUSE_MS = 1_000;

/** Options of {@link Subscriber}. */
export interface SubscriberOptions {
  /** Makes a connection; it must give up when the signal aborts. */
  readonly open: (signal: AbortSignal) => Promise<RedisConnection>;
  readonly logger: Logger;
}

/** Makes a connection when somebody listens, and again after a problem for as long as somebody does. */
export class Subscriber implements Pick<PubSub, 'subscribe'> {
  readonly #options: SubscriberOptions;
  readonly #closed = new AbortController();
  readonly #listeners: Listeners;
  #connection: RedisConnection | undefined;
  #running: Promise<void> | undefined;
  /** Connections in a row that did not lead to a subscription. */
  #failures = 0;

  constructor(options: SubscriberOptions) {
    this.#options = options;
    this.#listeners = new Listeners({
      onOpened: (channel) => (this.#connection ? this.#request(this.#connection, channel) : this.#start()),
      onClosed: (channel) => this.#leave(channel),
    });
  }

  subscribe(
    channel: string,
    onMessage: (message: string) => void,
    signal: AbortSignal,
    onSubscribed?: () => void,
  ): Promise<void> {
    if (this.#closed.signal.aborted) return Promise.reject(closedError());
    return this.#listeners.add(channel, onMessage, signal, onSubscribed);
  }

  #start(): void {
    this.#running ??= this.#run().finally(() => {
      this.#running = undefined;
      // Somebody may have come while the last connection was about to end.
      if (this.#isNeeded()) this.#start();
    });
  }

  #isNeeded(): boolean {
    return this.#listeners.channels.length > 0 && !this.#closed.signal.aborted;
  }

  async #run(): Promise<void> {
    const { signal } = this.#closed;
    while (this.#isNeeded()) {
      const reason = await this.#serve(signal).catch((error: unknown) => error);
      if (!this.#isNeeded()) return;
      if (this.#failures++ === 0)
        this.#options.logger.warn(
          `Lost the subscriptions to Redis, connecting again: ${errorMessage(reason)}`,
        );
      const pause = Math.min(MIN_PAUSE_MS * 2 ** (this.#failures - 1), MAX_PAUSE_MS);
      await sleep(pause, signal).catch(() => undefined);
    }
  }

  /** Subscribes over a new connection and returns why it has ended. */
  async #serve(signal: AbortSignal): Promise<ArgoError> {
    const connection = await this.#options.open(signal);
    connection.onMessage = (channel, message) => this.#listeners.deliver(channel, message);
    const pings = setInterval(() => void connection.send(['PING']).catch(() => undefined), PING_INTERVAL_MS);
    this.#connection = connection;
    try {
      for (const channel of this.#listeners.channels) this.#request(connection, channel);
      return await connection.closed;
    } finally {
      clearInterval(pings);
      this.#connection = undefined;
      this.#listeners.deactivate();
    }
  }

  #request(connection: RedisConnection, channel: string): void {
    connection.send(['SUBSCRIBE', channel]).then(
      () => {
        this.#failures = 0;
        this.#listeners.activate(channel);
      },
      (error: unknown) => connection.close(error),
    );
  }

  /** The connection stays, as the next listener is likely to come soon. */
  #leave(channel: string): void {
    this.#connection?.send(['UNSUBSCRIBE', channel]).catch(() => undefined);
  }

  /** The connection at this moment, if there is one. */
  get connection(): RedisConnection | undefined {
    return this.#connection;
  }

  /** Ends all subscriptions with an error. */
  async close(): Promise<void> {
    this.#closed.abort();
    this.#listeners.close(closedError());
    this.#connection?.close();
    await this.#running;
  }
}

/** The error of everything that is asked of a closed client. */
export const closedError = (): ArgoError =>
  new ArgoError('FAILED_PRECONDITION', 'the Redis client is closed');
