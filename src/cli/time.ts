/** Times as Go programs print them. */
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { type GoTime, goTime } from '../gotemplate/time.ts';

/** Go's `time.Time.String()`. */
export const TIME_LAYOUT = '2006-01-02 15:04:05.999999999 -0700 MST';

/** A time in the time zone of the computer, which `TZ` can change. */
export function localTime(date: Date, env: Environment): GoTime {
  try {
    return goTime(date, env['TZ'] || Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return goTime(date);
  }
}

/** A time in the API as a table shows it. */
export const timeText = (time: string | undefined, env: Environment): string =>
  time ? localTime(new Date(time), env).format(TIME_LAYOUT) : '<nil>';

/** How long ago something was, in the two largest units, as `kubectl` shows it. */
export function humanDuration(milliseconds: number): string {
  const seconds = Math.trunc(milliseconds / 1000);
  if (seconds < -1) return '<invalid>';
  if (seconds < 0) return '0s';
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.trunc(seconds / 60);
  if (minutes < 10) return twoUnits(minutes, 'm', seconds % 60, 's');
  if (minutes < 180) return `${minutes}m`;
  const hours = Math.trunc(minutes / 60);
  if (hours < 8) return twoUnits(hours, 'h', minutes % 60, 'm');
  if (hours < 48) return `${hours}h`;
  const days = Math.trunc(hours / 24);
  if (hours < 192) return twoUnits(days, 'd', hours % 24, 'h');
  if (days < 730) return `${days}d`;
  const years = Math.trunc(days / 365);
  return days < 2920 ? twoUnits(years, 'y', days % 365, 'd') : `${years}y`;
}

const twoUnits = (large: number, largeUnit: string, small: number, smallUnit: string): string =>
  `${large}${largeUnit}${small === 0 ? '' : `${small}${smallUnit}`}`;

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 12 * MONTH;

/** Texts for differences of less than so many seconds. `#` stands for the number of units. */
const DISTANCES: readonly [below: number, text: string, unit?: number][] = [
  [2, '1 second'],
  [MINUTE, '# seconds', 1],
  [2 * MINUTE, '1 minute'],
  [HOUR, '# minutes', MINUTE],
  [2 * HOUR, '1 hour'],
  [DAY, '# hours', HOUR],
  [2 * DAY, '1 day'],
  [WEEK, '# days', DAY],
  [2 * WEEK, '1 week'],
  [MONTH, '# weeks', WEEK],
  [2 * MONTH, '1 month'],
  [YEAR, '# months', MONTH],
  [18 * MONTH, '1 year'],
  [2 * YEAR, '2 years'],
  [37 * YEAR, '# years', YEAR],
];

/** How long ago something was, or how long it takes until then, in words: `3 weeks ago`. */
export function relativeTime(date: Date): string {
  const difference = (Date.now() - date.getTime()) / 1000;
  const seconds = Math.abs(difference);
  if (seconds < 1) return 'now';
  const [, text = 'a long while', unit = 1] = DISTANCES.find(([below]) => seconds < below) ?? [];
  const label = difference < 0 ? 'from now' : 'ago';
  return `${text.replace('#', String(Math.trunc(seconds / unit)))} ${label}`;
}

/** Reads a duration such as `3h`: one number with the unit `s`, `m`, `h` or `d`. Returns seconds. */
export function parseSeconds(text: string): number {
  const [, number, unit] = /^(\d+)([smhd])$/.exec(text) ?? [];
  if (number === undefined || unit === undefined)
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `invalid since format '${text}', expected format <duration><unit> (e.g. 3h)`,
    );
  return Number(number) * (SECONDS[unit] ?? 1);
}

const SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86400 };
