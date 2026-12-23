/** When failed syncs are tried again. */
import type { RetryStrategy } from '../api/types.ts';
import { parseDuration } from '../duration.ts';
import { ArgoError } from '../errors.ts';

const DEFAULT_DELAY = 5_000;
const DEFAULT_FACTOR = 2;
const DEFAULT_MAX_DELAY = 180_000;

/** Pause before the next attempt, after some retries. Throws INVALID_ARGUMENT for durations that are none. */
export function retryDelay(strategy: RetryStrategy | undefined, retries: number): number {
  const { duration, maxDuration, factor = DEFAULT_FACTOR } = strategy?.backoff ?? {};
  const delay = duration ? parseDelay(duration) : DEFAULT_DELAY;
  const maximum = maxDuration ? parseDelay(maxDuration) : DEFAULT_MAX_DELAY;
  const next = delay * factor ** retries;
  return maximum > 0 ? Math.min(maximum, next) : next;
}

/** Reads a duration. A number without a unit counts as seconds. */
function parseDelay(text: string): number {
  if (/^[+-]?\d+$/.test(text)) return Number(text) * 1000;
  try {
    return parseDuration(text);
  } catch {
    throw new ArgoError('INVALID_ARGUMENT', `unable to parse ${text} as a duration`);
  }
}
