/** Runs tasks in the background, only a few at the same time. */
import { errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';

/** Something to do. The signal ends it when the pool gives up. */
export type Task = (signal: AbortSignal) => Promise<void>;

/** Options of {@link TaskPool}. */
export interface TaskPoolOptions {
  /** Tasks that run at the same time. */
  readonly parallelism: number;
  /** Tasks that may wait; any number by default. */
  readonly maxWaiting?: number;
  readonly logger: Logger;
}

/** Runs tasks in the order in which they come. A task that fails gets logged. */
export class TaskPool {
  readonly #options: TaskPoolOptions;
  readonly #waiting = new Set<{ readonly run: Task }>();
  readonly #delayed = new Map<NodeJS.Timeout, Task>();
  readonly #workers = new Set<Promise<void>>();
  /** Workers that still look for tasks. */
  #active = 0;
  readonly #stop = new AbortController();
  #isClosed = false;

  constructor(options: TaskPoolOptions) {
    this.#options = options;
  }

  /** Adds a task. Returns false when too many are waiting or the pool is closed. */
  add(task: Task): boolean {
    const { parallelism, maxWaiting = Number.POSITIVE_INFINITY } = this.#options;
    if (this.#isClosed || this.#waiting.size >= maxWaiting) return false;
    this.#waiting.add({ run: task });
    if (this.#active < parallelism) this.#startWorker();
    return true;
  }

  /** Adds a task after a while. */
  addLater(task: Task, delayMs: number): void {
    const timer = setTimeout(() => {
      this.#delayed.delete(timer);
      this.add(task);
    }, delayMs);
    this.#delayed.set(timer, task);
  }

  #startWorker(): void {
    this.#active++;
    const worker = this.#work().finally(() => this.#workers.delete(worker));
    this.#workers.add(worker);
  }

  async #work(): Promise<void> {
    const { signal } = this.#stop;
    // Also gets the tasks that are added in the meantime.
    for (const task of this.#waiting) {
      this.#waiting.delete(task);
      if (signal.aborted) break;
      try {
        await task.run(signal);
      } catch (error) {
        if (!signal.aborted) this.#options.logger.error(`Background task failed: ${errorMessage(error)}`);
      }
    }
    this.#active--;
  }

  /** Runs what is waiting, at once also what was meant for later. When the signal is aborted, it gives up on the rest. */
  async close(signal?: AbortSignal): Promise<void> {
    const delayed = [...this.#delayed];
    this.#delayed.clear();
    for (const [timer, task] of delayed) {
      clearTimeout(timer);
      this.add(task);
    }
    this.#isClosed = true;
    const stop = (): void => this.#stop.abort(signal?.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      while (this.#workers.size > 0) await Promise.all(this.#workers);
    } finally {
      signal?.removeEventListener('abort', stop);
      this.#stop.abort();
    }
  }
}
