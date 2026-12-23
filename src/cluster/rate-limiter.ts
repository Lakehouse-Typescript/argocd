/** Limits for requests to an API server: how many per second, and how many at the same time. */
import { sleep } from '../async.ts';
import { ArgoError } from '../errors.ts';

/**
 * A token bucket: allows `burst` requests at once and `qps` per second on average. Waiting requests are served in the
 * order of their calls.
 */
export class RateLimiter {
  readonly #qps: number;
  readonly #burst: number;
  #tokens: number;
  #updated = performance.now();

  constructor(qps: number, burst: number) {
    this.#qps = qps;
    this.#burst = Math.max(1, burst);
    this.#tokens = this.#burst;
  }

  /** Resolves when the next request may be sent. */
  async wait(signal?: AbortSignal): Promise<void> {
    const now = performance.now();
    this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#updated) / 1000) * this.#qps);
    this.#updated = now;
    this.#tokens -= 1;
    if (this.#tokens >= 0) return;
    try {
      await sleep((-this.#tokens / this.#qps) * 1000, signal);
    } catch (error) {
      this.#tokens += 1; // the request is not going to be sent
      throw new ArgoError('ABORTED', 'client rate limiter Wait returned an error: context canceled', {
        cause: error,
      });
    }
  }
}

/** Lets a limited number of tasks run at the same time; the others wait for their turn. */
export class ConcurrencyLimiter {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.#free = Math.max(1, limit);
  }

  /** Runs `work` as soon as there is room for it. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}
