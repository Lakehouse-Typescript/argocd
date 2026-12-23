/** Tells clients about changes of applications and application sets, as they come from the watch. */
import {
  type ResourceStore,
  type StoreChange,
  type StoredObject,
  storeKey,
} from '../../application/store.ts';
import { type Logger, silentLogger } from '../../log.ts';
import { Flag } from './flag.ts';

/** A change as clients get to see it. */
export interface ChangeEvent<T> {
  readonly type: 'ADDED' | 'MODIFIED' | 'DELETED';
  /** For `DELETED`, how the object was before. */
  readonly object: T;
}

/** The events since a client has subscribed. It has to be closed. */
export interface Subscription<T> extends Disposable {
  /** Yields the events until the signal is aborted. */
  events(signal: AbortSignal): AsyncGenerator<ChangeEvent<T>, void, undefined>;
  close(): void;
}

/** How many events may wait for a slow client. */
const BUFFER_SIZE = 1000;

class Queue<T> implements Subscription<T> {
  readonly #accepts: (event: ChangeEvent<T>) => boolean;
  readonly #size: number;
  readonly #onClose: (queue: Queue<T>) => void;
  #waiting: ChangeEvent<T>[] = [];
  readonly #changed = new Flag();

  constructor(accepts: (event: ChangeEvent<T>) => boolean, size: number, onClose: (queue: Queue<T>) => void) {
    this.#accepts = accepts;
    this.#size = size;
    this.#onClose = onClose;
  }

  /** Returns false when there is no room for the event. */
  add(event: ChangeEvent<T>): boolean {
    if (!this.#accepts(event)) return true;
    if (this.#waiting.length >= this.#size) return false;
    this.#waiting.push(event);
    this.#changed.raise();
    return true;
  }

  async *events(signal: AbortSignal): AsyncGenerator<ChangeEvent<T>, void, undefined> {
    const onAbort = (): void => this.#changed.raise();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (!signal.aborted) {
        const events = this.#waiting;
        this.#waiting = [];
        for (const event of events) {
          yield event;
          if (signal.aborted) return;
        }
        if (this.#waiting.length === 0) await this.#changed.wait();
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  close(): void {
    this.#onClose(this);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

type Store<T extends StoredObject> = Pick<ResourceStore<T>, 'get' | 'onChange' | 'values' | 'writeBack'>;

/** How long to wait for the watch after a change. */
const MAX_DELAY = 2000;

/** Options of {@link Broadcaster}. */
export interface BroadcasterOptions {
  /** How many events may wait for a slow client, 1000 by default. Later ones are lost for it. */
  readonly bufferSize?: number | undefined;
  readonly logger?: Logger;
}

/** Follows a store and passes its changes on to any number of clients. */
export class Broadcaster<T extends StoredObject> implements Disposable {
  readonly #subscriptions = new Set<Queue<T>>();
  readonly #bufferSize: number;
  readonly #logger: Logger;
  readonly #store: Store<T>;
  readonly #stop: () => void;
  #resourceVersion = '';

  constructor(store: Store<T>, { bufferSize = BUFFER_SIZE, logger = silentLogger }: BroadcasterOptions = {}) {
    this.#bufferSize = bufferSize;
    this.#logger = logger;
    this.#store = store;
    for (const object of store.values()) this.#note(object);
    this.#stop = store.onChange((change) => this.#publish(change));
  }

  /** The newest version that was seen. A client can watch from there on after it has got a list. */
  get resourceVersion(): string {
    return this.#resourceVersion;
  }

  /** Collects the events from now on for which `accepts` is true. */
  subscribe(accepts: (event: ChangeEvent<T>) => boolean = () => true): Subscription<T> {
    const queue = new Queue(accepts, this.#bufferSize, (closed) => this.#subscriptions.delete(closed));
    this.#subscriptions.add(queue);
    return queue;
  }

  /** Waits until the store knows an object that was just written, so that the next request sees it. */
  async untilKnown(object: T, signal: AbortSignal): Promise<void> {
    this.#store.writeBack(object);
    const key = storeKey(object);
    const version = versionOf(object.metadata.resourceVersion);
    const isKnown = (): boolean => versionOf(this.#store.get(key)?.metadata.resourceVersion) >= version;
    if (isKnown()) return;
    const subscription = this.subscribe((event) => storeKey(event.object) === key);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(MAX_DELAY)]);
    try {
      for await (const _ of subscription.events(limit)) if (isKnown()) return;
    } finally {
      subscription.close();
    }
    this.#logger.warn('waitSync failed: timed out', { object: key });
  }

  /** Stops following the store. */
  close(): void {
    this.#stop();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #publish({ before, after }: StoreChange<T>): void {
    const object = after ?? before;
    if (object === undefined) return;
    this.#note(object);
    const type = after === undefined ? 'DELETED' : before === undefined ? 'ADDED' : 'MODIFIED';
    for (const subscription of this.#subscriptions) {
      if (subscription.add({ type, object })) continue;
      const { name, namespace } = object.metadata;
      this.#logger.warn('unable to send event notification', { name, namespace });
    }
  }

  #note({ metadata: { resourceVersion = '' } }: T): void {
    if (versionOf(resourceVersion) > versionOf(this.#resourceVersion))
      this.#resourceVersion = resourceVersion;
  }
}

/** A resource version as a number; 0 when it is none. */
export function versionOf(resourceVersion: string | undefined): number {
  return /^\d+$/.test(resourceVersion ?? '') ? Number(resourceVersion) : 0;
}
