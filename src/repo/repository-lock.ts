/** The lock for repositories that are checked out. */
import { throwIfAborted } from '../async.ts';
import { waitFor, wakeAll } from '../locks.ts';
import { wrapCause } from '../settings/status-error.ts';

/** Gives something back. Calling it again has no effect. */
export type Release = () => Promise<void>;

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
