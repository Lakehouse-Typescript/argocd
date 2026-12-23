/** Queues of keys to work on, with the rules that controllers of Kubernetes follow. */
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';

/** How fast keys come back that are added with {@link WorkQueue.addRateLimited}. */
export interface QueueLimits {
  /** Keys that may be added at once before `bucketQps` counts. */
  bucketSize: number;
  /** Keys per second; Infinity for no limit. */
  bucketQps: number;
  /** Time without additions after which the delay of a key starts from the beginning; 0 keeps it at the base delay. */
  failureCooldownMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoffFactor: number;
}

/** The limits of the original: hardly any. */
export const DEFAULT_QUEUE_LIMITS: Readonly<QueueLimits> = {
  bucketSize: 500,
  bucketQps: Number.POSITIVE_INFINITY,
  failureCooldownMs: 0,
  baseDelayMs: 1,
  maxDelayMs: 1000,
  backoffFactor: 1.5,
};

/** Longest delay that a timer of Node.js can have. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Gets told what happens in a queue, for metrics. Times are in milliseconds. */
export interface QueueObserver {
  onAdded?(): void;
  /** A key was added with a delay. */
  onDelayed?(): void;
  /** Work on a key begins. */
  onStarted?(waitedMs: number): void;
  onDone?(workedMs: number): void;
}

/** Options of {@link WorkQueue}. */
export interface WorkQueueOptions {
  limits?: Partial<QueueLimits> | undefined;
  observer?: QueueObserver | undefined;
  logger?: Logger | undefined;
}

/**
 * A queue that has each key only once. A key that is added while somebody works on it comes back when that work is
 * done, so nobody ever works on the same key twice at the same time.
 */
export class WorkQueue {
  readonly #limits: QueueLimits;
  readonly #logger: Logger;
  readonly #observer: QueueObserver;
  /** Keys that wait, in the order they were added, with the time when that was. */
  readonly #waiting = new Map<string, number>();
  /** Keys that somebody works on, with the time when that began. */
  readonly #running = new Map<string, number>();
  /** Keys that were added while they were running. */
  readonly #again = new Set<string>();
  readonly #delayed = new Map<string, { timer: NodeJS.Timeout; due: number }>();
  readonly #failures = new Map<string, { count: number; last: number }>();
  #tokens: number;
  #refilled = performance.now();
  #idleWorkers: (() => void)[] = [];
  #isClosed = false;

  constructor({ limits, logger = silentLogger, observer = {} }: WorkQueueOptions = {}) {
    this.#limits = { ...DEFAULT_QUEUE_LIMITS, ...limits };
    this.#tokens = this.#limits.bucketSize;
    this.#logger = logger;
    this.#observer = observer;
  }

  /** Number of keys that wait for a worker. */
  get size(): number {
    return this.#waiting.size;
  }

  /** Number of keys that somebody works on. */
  get running(): number {
    return this.#running.size;
  }

  /** For how many milliseconds each worker that is busy has worked on its key. */
  get workTimes(): number[] {
    const now = performance.now();
    return [...this.#running.values()].map((started) => now - started);
  }

  add(key: string): void {
    if (this.#isClosed || this.#waiting.has(key) || this.#again.has(key)) return;
    this.#observer.onAdded?.();
    if (this.#running.has(key)) this.#again.add(key);
    else this.#enqueue(key);
  }

  #enqueue(key: string): void {
    this.#waiting.set(key, performance.now());
    this.#idleWorkers.pop()?.();
  }

  /** Adds a key after a while. A key that is due earlier already stays that way. */
  addAfter(key: string, milliseconds: number): void {
    if (this.#isClosed) return;
    if (milliseconds > 0) {
      this.#observer.onDelayed?.();
      this.#delay(key, milliseconds);
    } else this.add(key);
  }

  #delay(key: string, milliseconds: number): void {
    const due = performance.now() + milliseconds;
    const known = this.#delayed.get(key);
    if (known && known.due <= due) return;
    clearTimeout(known?.timer);
    const timer = setTimeout(
      () => {
        this.#delayed.delete(key);
        const left = due - performance.now();
        if (left > 1) this.#delay(key, left);
        else this.add(key);
      },
      Math.min(milliseconds, MAX_TIMER_MS),
    );
    this.#delayed.set(key, { timer, due });
  }

  /** Adds a key with a delay that grows when it is added again and again. */
  addRateLimited(key: string): void {
    this.addAfter(key, Math.max(this.#backoff(key), this.#bucketDelay()));
  }

  /** Lets the next {@link addRateLimited} of a key start with the shortest delay. */
  forget(key: string): void {
    this.#failures.delete(key);
  }

  #backoff(key: string): number {
    const { failureCooldownMs, baseDelayMs, maxDelayMs, backoffFactor } = this.#limits;
    const now = performance.now();
    const known = this.#failures.get(key);
    if (known && now - known.last >= failureCooldownMs) this.#failures.delete(key);
    if (failureCooldownMs <= 0) return baseDelayMs;
    const count = this.#failures.get(key)?.count ?? 0;
    this.#failures.set(key, { count: count + 1, last: now });
    return Math.min(baseDelayMs * backoffFactor ** count, maxDelayMs);
  }

  #bucketDelay(): number {
    const { bucketSize, bucketQps } = this.#limits;
    if (!Number.isFinite(bucketQps) || bucketQps > 1e9) return 0;
    const now = performance.now();
    this.#tokens = Math.min(bucketSize, this.#tokens + ((now - this.#refilled) / 1000) * bucketQps) - 1;
    this.#refilled = now;
    return this.#tokens >= 0 ? 0 : (-this.#tokens / bucketQps) * 1000;
  }

  /**
   * Works on the keys with a number of workers until the signal is aborted. Returns when the work that was running
   * then has ended. Failures are logged; whoever needs another attempt has to add the key again.
   */
  async run(
    workers: number,
    process: (key: string, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const close = (): void => this.#close();
    if (signal.aborted) close();
    signal.addEventListener('abort', close, { once: true });
    const work = async (): Promise<void> => {
      while (true) {
        const key = await this.#next();
        if (key === undefined) return;
        const started = performance.now();
        try {
          await process(key, signal);
        } catch (error) {
          if (!signal.aborted)
            this.#logger.error(`Failed to process ${key}: ${errorMessage(error)}`, { key });
        } finally {
          this.#running.delete(key);
          if (this.#again.delete(key)) this.#enqueue(key);
          this.#observer.onDone?.(performance.now() - started);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, workers) }, work));
    signal.removeEventListener('abort', close);
  }

  async #next(): Promise<string | undefined> {
    while (!this.#isClosed) {
      for (const [key, added] of this.#waiting) {
        const now = performance.now();
        this.#waiting.delete(key);
        this.#running.set(key, now);
        this.#observer.onStarted?.(now - added);
        return key;
      }
      await new Promise<void>((resolve) => this.#idleWorkers.push(resolve));
    }
    return undefined;
  }

  #close(): void {
    this.#isClosed = true;
    for (const { timer } of this.#delayed.values()) clearTimeout(timer);
    this.#delayed.clear();
    this.#waiting.clear();
    this.#again.clear();
    for (const wake of this.#idleWorkers) wake();
    this.#idleWorkers = [];
  }
}
