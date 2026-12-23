/**
 * The `os` library in two variants: Argo CD's safe one with only `time` and `date` (`oslib_safe.go`), and the full one
 * of gopher-lua, whose functions that would affect the host only raise an error here.
 */

import { libraryTable, libraryTemplate } from './base-library.ts';
import { chargeSteps, chargeString } from './limits.ts';
import { parseNumber, toInt } from './number.ts';
import { expandTemplate } from './string-library.ts';
import type { LuaState, LuaThread } from './thread.ts';
import { type Builtin, builtinFunction, LuaTable, toLuaString } from './value.ts';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A point in time with the fields of one time zone. */
class ZonedTime {
  private readonly date: Date;
  /** Offset from UTC in minutes. */
  private readonly offset: number;
  private zone: string | undefined;
  readonly isUtc: boolean;

  constructor(seconds: number, isUtc: boolean) {
    const instant = new Date(seconds * 1000);
    this.isUtc = isUtc;
    this.offset = isUtc ? 0 : -instant.getTimezoneOffset();
    this.date = new Date(instant.getTime() + this.offset * 60_000);
  }

  get isValid(): boolean {
    return !Number.isNaN(this.date.getTime());
  }

  get year(): number {
    return this.date.getUTCFullYear();
  }

  get month(): number {
    return this.date.getUTCMonth() + 1;
  }

  get day(): number {
    return this.date.getUTCDate();
  }

  get hour(): number {
    return this.date.getUTCHours();
  }

  get minute(): number {
    return this.date.getUTCMinutes();
  }

  get second(): number {
    return this.date.getUTCSeconds();
  }

  /** 0 is Sunday. */
  get weekday(): number {
    return this.date.getUTCDay();
  }

  get zoneOffset(): string {
    const minutes = Math.abs(this.offset);
    return `${this.offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}${two(minutes % 60)}`;
  }

  /** Abbreviation such as CET. Where JavaScript knows none, the offset is shown, as Go does for such zones. */
  get zoneName(): string {
    this.zone ??= this.findZoneName();
    return this.zone;
  }

  private findZoneName(): string {
    const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
    if (this.isUtc || timeZone === 'UTC') {
      return 'UTC';
    }
    const instant = this.date.getTime() - this.offset * 60_000;
    const name = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value;
    if (name !== undefined && !/^(?:GMT|UTC)[+-]/.test(name)) {
      return name;
    }
    return this.offset % 60 === 0 ? this.zoneOffset.slice(0, 3) : this.zoneOffset;
  }
}

const two = (value: number): string => String(value).padStart(2, '0');

const DATE_FIELDS: Record<string, (time: ZonedTime) => string> = {
  // The Go layout that gopher-lua uses here has a typing error, so it is no weekday but this text.
  a: () => 'mon',
  A: (time) => DAYS[time.weekday]!,
  b: (time) => shortMonth(time),
  B: (time) => MONTHS[time.month - 1]!,
  c: (time) => `${shortDate(time)} ${clock(time)} ${time.zoneName}`,
  d: (time) => two(time.day),
  F: (time) => `${fourDigits(time.year)}-${two(time.month)}-${two(time.day)}`,
  H: (time) => two(time.hour),
  I: (time) => two(time.hour % 12 || 12),
  m: (time) => two(time.month),
  M: (time) => two(time.minute),
  p: (time) => (time.hour < 12 ? 'AM' : 'PM'),
  P: (time) => (time.hour < 12 ? 'am' : 'pm'),
  S: (time) => two(time.second),
  w: (time) => String(time.weekday),
  x: (time) => `${two(time.hour)}/${two(time.minute)}/${two(time.second)}`,
  X: (time) => `${clock(time)}:${two(time.second)}`,
  y: (time) => shortYear(time),
  Y: (time) => fourDigits(time.year),
  z: (time) => time.zoneOffset,
  Z: (time) => time.zoneName,
};

const shortMonth = (time: ZonedTime): string => MONTHS[time.month - 1]!.slice(0, 3);

const shortYear = (time: ZonedTime): string => two(Math.max(time.year, 0) % 100);

const shortDate = (time: ZonedTime): string => `${two(time.day)} ${shortMonth(time)} ${shortYear(time)}`;

const clock = (time: ZonedTime): string => `${two(time.hour)}:${two(time.minute)}`;

const fourDigits = (value: number): string =>
  (value < 0 ? '-' : '') + String(Math.abs(value)).padStart(4, '0');

/** `os.date`. Only the full variant honours `!` (UTC) together with an explicit time. */
const date =
  (isSafe: boolean): Builtin =>
  (L) => {
    let format = '%c';
    let isUtc = false;
    let seconds = Math.floor(Date.now() / 1000);
    if (L.argCount >= 1) {
      format = L.checkString(1);
      if (format.startsWith('!')) {
        format = format.replace(/^!+/, '');
        isUtc = true;
      }
      if (L.argCount >= 2) {
        seconds = L.checkInt(2);
        isUtc &&= !isSafe;
      }
    }
    chargeSteps(100 + format.length * 4);
    const time = new ZonedTime(seconds, isUtc);
    if (!time.isValid) {
      throw L.argError(2, 'time out of range');
    }
    if (format.startsWith('*t')) {
      const { year, month, day, hour, minute, second, weekday } = time;
      const names = ['year', 'month', 'day', 'hour', 'min', 'sec', 'wday', 'yday', 'isdst'];
      L.push(new LuaTable([], names, [year, month, day, hour, minute, second, weekday + 1, 0, false]));
      return 1;
    }
    const text = expandTemplate(format, (char) =>
      Object.hasOwn(DATE_FIELDS, char) ? toLuaString(DATE_FIELDS[char]!(time)) : undefined,
    );
    chargeString(text.length);
    L.push(text);
    return 1;
  };

/** Reads a field of the table for `os.time`; only the full variant accepts numbers in strings. */
function dateField(table: LuaTable, name: string, fallback: number, isSafe: boolean): number {
  const value = table.getString(name);
  if (typeof value === 'number') {
    return toInt(value);
  }
  if (isSafe || typeof value !== 'string') {
    return fallback;
  }
  let text = value.replace(/^ +/, '');
  if (/^0(?!x)/i.test(text)) {
    text = text.replace(/^0+/, '');
    if (text === '') {
      return 0;
    }
  }
  const parsed = parseNumber(text);
  return parsed === undefined ? fallback : toInt(parsed);
}

const time =
  (isSafe: boolean): Builtin =>
  (L) => {
    if (L.argCount === 0 || (!isSafe && L.arg(1) === undefined)) {
      L.push(Math.floor(Date.now() / 1000));
      return 1;
    }
    const table = L.checkTable(1);
    const field = (name: string, fallback: number): number => dateField(table, name, fallback, isSafe);
    const instant = new Date(2000, 0, 1);
    instant.setFullYear(field('year', -1), field('month', -1) - 1, field('day', -1));
    instant.setHours(field('hour', 12), field('min', 0), field('sec', 0), 0);
    if (Number.isNaN(instant.getTime())) {
      throw L.argError(1, 'time out of range');
    }
    L.push(Math.floor(instant.getTime() / 1000));
    return 1;
  };

/** A function that would affect the host. */
export function unavailable(name: string): Builtin {
  return (L: LuaThread) => {
    throw L.error(`${name} is not available in the sandbox`);
  };
}

const SAFE_OS = libraryTemplate({ time: time(true), date: date(true) });

const FULL_OS = libraryTemplate({
  clock(L) {
    L.push(performance.now() / 1000);
    return 1;
  },
  date: date(false),
  difftime(L) {
    L.push(L.checkInt(1) - L.checkInt(2));
    return 1;
  },
  execute: unavailable('os.execute'),
  exit: unavailable('os.exit'),
  getenv(L) {
    // The environment of the host is not visible.
    L.checkString(1);
    L.push(undefined);
    return 1;
  },
  remove: unavailable('os.remove'),
  rename: unavailable('os.rename'),
  setenv: unavailable('os.setenv'),
  setlocale(L) {
    L.push(false);
    return 1;
  },
  time: time(false),
  tmpname: unavailable('os.tmpname'),
});

export function openOs(state: LuaState): void {
  state.globals.setString('os', libraryTable(FULL_OS));
}

/** The loader through which `require("os")` returns the safe functions. There is no global `os` for them. */
export const SAFE_OS_LOADER = builtinFunction((L) => {
  L.push(libraryTable(SAFE_OS));
  return 1;
});
