/** Small helpers for asynchronous code. */
import { ArgoError } from './errors.ts';

/** Throws an `ABORTED` error when the signal was aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortedError(signal);
}

function abortedError(signal: AbortSignal): ArgoError {
  return new ArgoError('ABORTED', 'operation was aborted', { cause: signal.reason });
}

/** Longest time that a timer of Node.js can wait; longer ones would not wait at all. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Waits; rejects with an `ABORTED` error as soon as the signal is aborted. */
export async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  let left = milliseconds;
  for (; left > MAX_TIMER_MS; left -= MAX_TIMER_MS) await sleepOnce(MAX_TIMER_MS, signal);
  await sleepOnce(left, signal);
}

/** Waits before each call of `work`, and returns once the signal is aborted. `work` must not fail. */
export async function repeat(
  milliseconds: number,
  work: () => Promise<void> | void,
  signal: AbortSignal,
): Promise<void> {
  while (true) {
    await sleep(milliseconds, signal).catch(() => undefined);
    if (signal.aborted) return;
    await work();
  }
}

/**
 * Waits for work, but not longer than until the signal is aborted; then it rejects with an `ABORTED` error. The work
 * goes on, e.g. because others wait for it too.
 */
export function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(abortedError(signal));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function sleepOnce(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      if (signal !== undefined) reject(abortedError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Calls `work` for every item, at most `limit` at a time, and returns the results in the order of the items.
 * After a failure no new work starts; the first error is thrown once the running work has ended.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (next < items.length && failure === undefined) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return results;
}

/** Options of {@link retry}. */
export interface RetryOptions {
  /** Total number of attempts. */
  attempts: number;
  /** Pause before the second attempt. */
  delayMs: number;
  /** Factor by which the pause grows; 1 by default. */
  factor?: number;
  /** True when another attempt may help. */
  isRetryable: (error: unknown) => boolean;
  signal?: AbortSignal | undefined;
}

/** Calls `work` until it succeeds, fails with an error that is not retryable, or runs out of attempts. */
export async function retry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  let delay = options.delayMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= options.attempts || !options.isRetryable(error)) throw error;
    }
    await sleep(delay, options.signal);
    delay *= options.factor ?? 1;
  }
}
