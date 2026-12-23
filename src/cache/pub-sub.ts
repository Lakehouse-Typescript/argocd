/** Messages between the processes of an installation, such as "the resource tree of this application has changed". */
import type { ArgoError } from '../errors.ts';

/** Sends messages to everybody who listens at that moment. Nothing is stored. */
export interface PubSub {
  publish(channel: string, message: string, signal?: AbortSignal): Promise<void>;
  /**
   * Calls `onMessage` for each message until the signal aborts. A lost connection is made again; `onSubscribed` is
   * called every time when the subscription has taken effect, so after the first time messages may have been missed.
   * Rejects when a callback throws, or when the store is closed.
   */
  subscribe(
    channel: string,
    onMessage: (message: string) => void,
    signal: AbortSignal,
    onSubscribed?: () => void,
  ): Promise<void>;
}

/** The callbacks of one subscription. */
interface Listener {
  readonly onMessage: (message: string) => void;
  readonly onSubscribed: () => void;
  readonly end: (error?: unknown) => void;
}

interface Channel {
  readonly listeners: Set<Listener>;
  /** True while messages arrive. */
  isActive: boolean;
}

/** What {@link Listeners} tells its owner. */
export interface ListenersEvents {
  /** The first listener of a channel has come. */
  onOpened(channel: string): void;
  /** The last listener of a channel has gone. */
  onClosed(channel: string): void;
}

/** Who listens to which channel. */
export class Listeners {
  readonly #channels = new Map<string, Channel>();
  readonly #events: ListenersEvents;

  constructor(events: ListenersEvents) {
    this.#events = events;
  }

  /** Names of the channels that somebody listens to. */
  get channels(): string[] {
    return [...this.#channels.keys()];
  }

  /** Implements `subscribe` of {@link PubSub}. */
  add(
    channel: string,
    onMessage: (message: string) => void,
    signal: AbortSignal,
    onSubscribed: () => void = () => {},
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => listener.end();
      const listener: Listener = {
        onMessage,
        onSubscribed,
        end: (error) => {
          signal.removeEventListener('abort', onAbort);
          this.#remove(channel, listener);
          if (error === undefined) resolve();
          else reject(error);
        },
      };
      signal.addEventListener('abort', onAbort);
      const known = this.#channels.get(channel);
      if (known) {
        known.listeners.add(listener);
        if (known.isActive) callSafely(listener, onSubscribed);
      } else {
        this.#channels.set(channel, { listeners: new Set([listener]), isActive: false });
        this.#events.onOpened(channel);
      }
    });
  }

  #remove(name: string, listener: Listener): void {
    const channel = this.#channels.get(name);
    if (!channel?.listeners.delete(listener) || channel.listeners.size > 0) return;
    this.#channels.delete(name);
    this.#events.onClosed(name);
  }

  /** Hands a message to the listeners of a channel. */
  deliver(channel: string, message: string): void {
    for (const listener of this.#listenersOf(channel))
      callSafely(listener, () => listener.onMessage(message));
  }

  /** Tells the listeners of a channel that they get messages from now on. */
  activate(name: string): void {
    const channel = this.#channels.get(name);
    if (channel) channel.isActive = true;
    for (const listener of this.#listenersOf(name)) callSafely(listener, listener.onSubscribed);
  }

  /** Remembers that no messages arrive until channels are activated again. */
  deactivate(): void {
    for (const channel of this.#channels.values()) channel.isActive = false;
  }

  /** Ends all subscriptions with an error. */
  close(error: ArgoError): void {
    for (const name of this.channels) for (const listener of this.#listenersOf(name)) listener.end(error);
  }

  /** A copy, as listeners may leave while they are called. */
  #listenersOf(channel: string): Listener[] {
    return [...(this.#channels.get(channel)?.listeners ?? [])];
  }
}

/** A callback that throws ends its own subscription and no other. */
function callSafely(listener: Listener, callback: () => void): void {
  try {
    callback();
  } catch (error) {
    listener.end(error);
  }
}

/** Messages within this process, for installations without Redis. */
export class MemoryPubSub implements PubSub {
  readonly #listeners: Listeners = new Listeners({
    onOpened: (channel) => this.#listeners.activate(channel),
    onClosed: () => {},
  });

  async publish(channel: string, message: string): Promise<void> {
    this.#listeners.deliver(channel, message);
  }

  subscribe(
    channel: string,
    onMessage: (message: string) => void,
    signal: AbortSignal,
    onSubscribed?: () => void,
  ): Promise<void> {
    return this.#listeners.add(channel, onMessage, signal, onSubscribed);
  }
}
