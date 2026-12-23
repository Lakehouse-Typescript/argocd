/** Times and durations for people. */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Reads a time of the API server. Undefined for missing, broken and zero times. */
export function parseTime(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const time = Date.parse(text);
  // Go writes its zero time as 0001-01-01.
  return Number.isNaN(time) || time < 0 ? undefined : time;
}

/** A duration with its one or two largest units: `3 d 4 h`, `12 m`, `45 s`. */
export function formatSpan(milliseconds: number): string {
  const rest = Math.max(0, milliseconds);
  if (rest < MINUTE) return `${Math.floor(rest / SECOND)} s`;
  if (rest < HOUR) return `${Math.floor(rest / MINUTE)} m`;
  const [large, small, unit, smaller] = rest < DAY ? [HOUR, MINUTE, 'h', 'm'] : [DAY, HOUR, 'd', 'h'];
  const whole = Math.floor(rest / large);
  const part = Math.floor((rest % large) / small);
  return part === 0 || whole >= 10 ? `${whole} ${unit}` : `${whole} ${unit} ${part} ${smaller}`;
}

/** How long ago a time was, or how far ahead it is. */
export function formatRelative(time: number, now: number): string {
  const difference = now - time;
  if (Math.abs(difference) < 5 * SECOND) return 'just now';
  // What was set to end in 30 days should not say 29 at once.
  if (difference < 0) return `in ${formatSpan(-difference + (difference < -HOUR ? MINUTE : 0))}`;
  return `${formatSpan(difference)} ago`;
}

/** How long a text of {@link formatRelative} stays true. */
export function relativeLifetime(time: number, now: number): number {
  const age = Math.abs(now - time);
  if (age < MINUTE) return SECOND * 5;
  return age < HOUR ? MINUTE / 2 : HOUR / 4;
}

const SPAN_UNITS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** Reads a duration such as `30d` or `1h 30m` as seconds. Undefined when it is not one. */
export function parseSpan(text: string): number | undefined {
  if (!/^\s*(\d{1,9}\s*[smhd]\s*)+$/.test(text)) return undefined;
  let seconds = 0;
  for (const [, count, unit = ''] of text.matchAll(/(\d+)\s*([smhd])/g))
    seconds += Number(count) * (SPAN_UNITS[unit] ?? 0);
  return seconds;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** A time in the zone of the reader: `2026-05-04 13:37:00`. */
export function formatTime(time: number): string {
  const date = new Date(time);
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
