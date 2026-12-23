/** Small helpers for asynchronous code. */
import { ArgoError } from './errors.ts';

/** Throws an `ABORTED` error when the signal was aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortedError(signal);
}

function abortedError(signal: AbortSignal): ArgoError {
  return new ArgoError('ABORTED', 'operation was aborted', { cause: signal.reason });
}

/** Waits; rejects with an `ABORTED` error as soon as the signal is aborted. */
export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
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
