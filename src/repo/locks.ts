/** Locks of the repo server: repositories that are checked out, keys, and a limit for parallel work. */
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { wrapCause } from '../settings/status-error.ts';

/** Gives something back. Calling it again has no effect. */
export type Release = () => Promise<void>;

/** Waits until `wake` is called on the set, or rejects when the signal is aborted. */
function waitFor(waiters: Set<() => void>, signal: AbortSignal | undefined): Promise<void> {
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

const wakeAll = (waiters: Set<() => void>): void => {
  for (const wake of [...waiters]) wake();
};

const once = (work: () => Promise<void>): Release => {
  let result: Promise<void> | undefined;
  return () => {
    result ??= work();
    return result;
  };
};

interface RepositoryState {
  /** The revision in use; `undefined` when nobody uses the repository. */
  revision: string | undefined;
  lastRevision: string | undefined;
  allowConcurrent: boolean;
  /** Number of current users; 0 while the repository is being prepared or put away. */
  users: number;
  close: Release;
  waiters: Set<() => void>;
}

/** Lets operations share a checked out repository when they need the same revision; others wait. */
export class RepositoryLock {
  readonly #states = new Map<string, RepositoryState>();

  /**
   * Waits until the repository at `path` can be used at `revision`.
   *
   * @param allowConcurrent False when the operation changes files, so that it must be alone.
   * @param prepare Checks out the revision. `clean` is true when files of another operation may be left. Returns
   * what to do after the last user has finished.
   */
  async acquire(
    path: string,
    revision: string,
    allowConcurrent: boolean,
    prepare: (clean: boolean) => Promise<Release>,
    signal?: AbortSignal,
  ): Promise<Release> {
    const state = this.#stateOf(path);
    for (;;) {
      throwIfAborted(signal);
      if (state.revision === undefined) {
        await this.#prepare(state, revision, allowConcurrent, prepare);
        return once(() => this.#release(state));
      }
      if (state.users > 0 && state.revision === revision && state.allowConcurrent && allowConcurrent) {
        state.users++;
        return once(() => this.#release(state));
      }
      await waitFor(state.waiters, signal);
    }
  }

  #stateOf(path: string): RepositoryState {
    let state = this.#states.get(path);
    if (!state) {
      state = {
        revision: undefined,
        lastRevision: undefined,
        allowConcurrent: false,
        users: 0,
        close: async () => {},
        waiters: new Set(),
      };
      this.#states.set(path, state);
    }
    return state;
  }

  async #prepare(
    state: RepositoryState,
    revision: string,
    allowConcurrent: boolean,
    prepare: (clean: boolean) => Promise<Release>,
  ): Promise<void> {
    state.revision = revision;
    try {
      state.close = await prepare(!state.allowConcurrent || state.lastRevision !== revision);
      state.allowConcurrent = allowConcurrent;
      state.users = 1;
    } catch (error) {
      state.revision = undefined;
      // A checkout that failed half way may have left anything.
      state.lastRevision = undefined;
      throw wrapCause('failed to initialize repository resources', error);
    } finally {
      wakeAll(state.waiters);
    }
  }

  async #release(state: RepositoryState): Promise<void> {
    if (--state.users > 0) return;
    try {
      await state.close();
    } finally {
      state.lastRevision = state.revision;
      state.revision = undefined;
      wakeAll(state.waiters);
    }
  }
}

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
