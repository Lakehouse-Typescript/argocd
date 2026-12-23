/** Times and durations in settings. */
import { ArgoError } from '../errors.ts';
import { Location, parseTime, RFC3339, TimeError } from '../gotemplate/time.ts';

/** Writes a time in RFC 3339 with whole seconds. */
export const formatTimestamp = (time: Date): string => `${time.toISOString().slice(0, 19)}Z`;

/** Reads an RFC 3339 time. Throws CONFIG_INVALID. */
export function parseTimestamp(text: string): Date {
  try {
    const { unix, nanosecond } = parseTime(RFC3339, text, Location.utc);
    return new Date(Number(unix) * 1000 + Math.floor(nanosecond / 1e6));
  } catch (error) {
    if (error instanceof TimeError) throw new ArgoError('CONFIG_INVALID', error.message, { cause: error });
    throw error;
  }
}

const UNITS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Reads a whole number with one of the units `s`, `m`, `h` or `d` as milliseconds. Throws CONFIG_INVALID. */
export function parseSimpleDuration(text: string): number {
  const [, amount, unit = ''] = /^(\d+)([smhd])$/.exec(text) ?? [];
  const factor = UNITS[unit];
  if (amount === undefined || factor === undefined)
    throw new ArgoError(
      'CONFIG_INVALID',
      `invalid since format '${text}', expected format <duration><unit> (e.g. 3h)`,
    );
  return Number(amount) * factor;
}
