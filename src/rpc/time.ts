/** Times of the Kubernetes API: seconds and nanoseconds on the wire, RFC 3339 texts in JSON. */
import { GoTime, Location, parseTime, RFC3339 } from '../gotemplate/time.ts';

/** A point in time: seconds since 1970 and nanoseconds within the second. */
export interface Timestamp {
  readonly seconds: number | bigint;
  readonly nanos: number;
}

/** The layout of `metav1.MicroTime`. */
export const RFC3339_MICRO = '2006-01-02T15:04:05.000000Z07:00';

/** The seconds of Go's zero time, the first moment of year 1. */
const ZERO_SECONDS = -62_135_596_800;
/** The last second of year 9999. `Date` prints later years in another way. */
const LAST_SECONDS = 253_402_300_799;

/** True for Go's zero time, which stands for "no time" and is `null` in JSON. */
export const isZeroTime = (time: Timestamp): boolean =>
  Number(time.seconds) === ZERO_SECONDS && time.nanos === 0;

/** Writes a time as `metav1.Time` does: UTC, whole seconds; `null` for the zero time. */
export function timeText(time: Timestamp): string | null {
  if (isZeroTime(time)) return null;
  return `${dateAndTime(time)}Z`;
}

/** Writes a time as `metav1.MicroTime` does: UTC, always six digits after the seconds; `null` for the zero time. */
export function microtimeText(time: Timestamp): string | null {
  if (isZeroTime(time)) return null;
  const micros = Math.trunc(time.nanos / 1000);
  // A sender may give nanoseconds that do not fit into a second.
  const carry = Math.floor(micros / 1e6);
  const seconds = typeof time.seconds === 'bigint' ? time.seconds + BigInt(carry) : time.seconds + carry;
  return `${dateAndTime({ seconds, nanos: 0 })}.${String(micros - carry * 1e6).padStart(6, '0')}Z`;
}

function dateAndTime({ seconds }: Timestamp): string {
  if (seconds >= ZERO_SECONDS && seconds <= LAST_SECONDS)
    return new Date(Number(seconds) * 1000).toISOString().slice(0, 19);
  return new GoTime(BigInt(seconds), 0, Location.utc).format('2006-01-02T15:04:05');
}

const UTC_SECONDS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** Reads a time as Go does for a layout. Throws a `TimeError` with Go's message. */
export function parseTimestamp(text: string, layout: string = RFC3339): Timestamp {
  const milliseconds = layout === RFC3339 && UTC_SECONDS.test(text) ? Date.parse(text) : Number.NaN;
  // `Date` turns 31 February into March; Go rejects it.
  if (!Number.isNaN(milliseconds) && new Date(milliseconds).toISOString().startsWith(text.slice(0, 19)))
    return { seconds: milliseconds / 1000, nanos: 0 };
  const { unix, nanosecond } = parseTime(layout, text, Location.utc);
  return { seconds: Number(unix), nanos: nanosecond };
}
