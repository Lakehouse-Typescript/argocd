/** Lets asynchronous operations wait for each other. */
import { throwIfAborted } from './async.ts';
import { ArgoError } from './errors.ts';

/** Waits until `wake` is called on the set, or rejects when the signal is aborted. */
export function waitFor(waiters: Set<() => void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (): void => {
      waiters.delete(onWake);
      signal?.removeEventListener('abort', onAbort);
    };
    const onWake = (): void => {
      finish();
      resolve();
    };
    const onAbort = (): void => {
      finish();
      reject(new ArgoError('ABORTED', 'operation was aborted', { cause: signal?.reason }));
    };
    waiters.add(onWake);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Wakes everybody who waits on the set. */
export const wakeAll = (waiters: Set<() => void>): void => {
  for (const wake of [...waiters]) wake();
};

/** Runs work for the same key one after the other. */
export class KeyedMutex {
  readonly #busy = new Map<string, Set<() => void>>();

  /** Calls `work` once nobody else works for the key. */
  async run<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (;;) {
      throwIfAborted(signal);
      const waiters = this.#busy.get(key);
      if (!waiters) break;
      await waitFor(waiters, signal);
    }
    const waiters = new Set<() => void>();
    this.#busy.set(key, waiters);
    try {
      return await work();
    } finally {
      this.#busy.delete(key);
      wakeAll(waiters);
    }
  }
}

/** Limits how many operations run at the same time. They start in the order in which they came. */
export class Semaphore {
  readonly #limit: number;
  readonly #queue: Set<() => void>[] = [];
  #running = 0;

  /** @param limit Number of operations; 0 means no limit. */
  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Waits for a free place. Call the result to give it back. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    if (this.#limit > 0 && this.#running >= this.#limit) {
      const place = new Set<() => void>();
      this.#queue.push(place);
      try {
        // The operation that ends hands its place over, so the number of running ones stays the same.
        await waitFor(place, signal);
      } catch (error) {
        const index = this.#queue.indexOf(place);
        if (index >= 0) this.#queue.splice(index, 1);
        // The place was handed over at the same moment.
        else this.#giveBack();
        throw error;
      }
    } else {
      this.#running++;
    }
    let isReleased = false;
    return () => {
      if (isReleased) return;
      isReleased = true;
      this.#giveBack();
    };
  }

  #giveBack(): void {
    const next = this.#queue.shift();
    if (next) wakeAll(next);
    else this.#running--;
  }
}
