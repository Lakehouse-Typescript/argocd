/** Durations in the notation of Go, such as `1h30m`, as milliseconds, and times. */
import { ArgoError } from './errors.ts';
import { durationToString, parseDuration as parseNanoseconds, TimeError } from './gotemplate/time.ts';

/** Reads a duration such as `90s`, `1h30m` or `1.5h` as milliseconds. Throws INVALID_ARGUMENT for anything else. */
export const parseDuration = (text: string): number => Number(exactDuration(text)) / 1e6;

/** Rewrites a duration the way Go prints it: `90s` becomes `1m30s`. */
export const canonicalDuration = (text: string): string => durationToString(exactDuration(text));

function exactDuration(text: string): bigint {
  try {
    return parseNanoseconds(text);
  } catch (error) {
    if (error instanceof TimeError) throw new ArgoError('INVALID_ARGUMENT', error.message);
    throw error;
  }
}

/** Writes milliseconds as Go does: `90000` is `1m30s`. */
export const formatDuration = (milliseconds: number): string =>
  durationToString(BigInt(Math.round(milliseconds * 1e6)));

/** A time as the API server stores it: RFC 3339 with whole seconds, in UTC. */
export const timestamp = (time: Date | number = Date.now()): string =>
  `${new Date(time).toISOString().slice(0, 19)}Z`;
