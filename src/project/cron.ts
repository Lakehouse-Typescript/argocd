/**
 * Cron schedules of sync windows: the five fields minute, hour, day of month, month and day of week, with the same
 * syntax, errors and time arithmetic as the robfig/cron library of the original.
 */
import { ArgoError } from '../errors.ts';
import { numberError, parseInt64 } from '../gotemplate/strconv.ts';
import { trimSpace } from '../gotemplate/text.ts';
import { type Location, loadLocation } from '../gotemplate/time.ts';

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** The result of a schedule that never fires: the zero time of Go, 1 January of year 1. */
export const NEVER = -62_135_596_800;

interface Field {
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
}

const MINUTE: Field = { min: 0, max: 59 };
const HOUR: Field = { min: 0, max: 23 };
const DAY_OF_MONTH: Field = { min: 1, max: 31 };
const MONTH: Field = { min: 1, max: 12, names: MONTH_NAMES };
const DAY_OF_WEEK: Field = { min: 0, max: 6, names: DAY_NAMES };

/** Values a field allows. `any` is set when it contains `*` or `?`. */
interface Values {
  readonly allowed: ReadonlySet<number>;
  readonly any: boolean;
}

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

function parseNumber(text: string): number {
  const { value, error } = parseInt64(text, 10);
  if (error) throw invalid(`failed to parse int from ${text}: ${numberError('Atoi', text, error)}`);
  if (value < 0n) throw invalid(`negative number (${value}) not allowed: ${text}`);
  return Number(value);
}

function parseValue(text: string, field: Field): number {
  const index = field.names?.indexOf(text.toLowerCase()) ?? -1;
  return index === -1 ? parseNumber(text) : index + field.min;
}

/** Parses one element of a list: `*`, `5`, `1-5`, each with an optional `/step`. */
function parseRange(text: string, field: Field): { values: number[]; any: boolean } {
  const [range = '', ...steps] = text.split('/');
  const [low = '', ...high] = range.split('-');
  const isAny = low === '*' || low === '?';
  let start = field.min;
  let end = field.max;
  if (!isAny) {
    start = parseValue(low, field);
    if (high.length > 1) throw invalid(`too many hyphens: ${text}`);
    end = high.length === 0 ? start : parseValue(high[0] ?? '', field);
  }
  if (steps.length > 1) throw invalid(`too many slashes: ${text}`);
  const step = steps[0] === undefined ? 1 : parseNumber(steps[0]);
  if (steps.length === 1 && high.length === 0) end = field.max;

  if (start < field.min) throw invalid(`beginning of range (${start}) below minimum (${field.min}): ${text}`);
  if (end > field.max) throw invalid(`end of range (${end}) above maximum (${field.max}): ${text}`);
  if (start > end) throw invalid(`beginning of range (${start}) beyond end of range (${end}): ${text}`);
  if (step === 0) throw invalid(`step of range should be a positive number: ${text}`);
  const values: number[] = [];
  for (let value = start; value <= end; value += step) values.push(value);
  return { values, any: isAny && step === 1 };
}

function parseField(text: string, field: Field): Values {
  const allowed = new Set<number>();
  let any = false;
  for (const element of text.split(',')) {
    if (element === '') continue;
    const range = parseRange(element, field);
    for (const value of range.values) allowed.add(value);
    any ||= range.any;
  }
  return { allowed, any };
}

/** Local time fields of an instant. */
interface LocalTime {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEK = 7 * 86_400;

/** Converts between instants, in seconds since 1970, and the clocks of one place. */
class Clock {
  readonly #location: Location | undefined;
  /** Offsets at the start of weeks, because looking them up takes long. */
  readonly #weeks = new Map<number, number>();

  constructor(location: Location | undefined) {
    this.#location = location;
  }

  #weekOffset(location: Location, week: number): number {
    let offset = this.#weeks.get(week);
    if (offset === undefined) {
      offset = location.lookup(BigInt(week * WEEK)).offset;
      this.#weeks.set(week, offset);
    }
    return offset;
  }

  #offset(unix: number): number {
    if (this.#location === undefined) return 0;
    const week = Math.floor(unix / WEEK);
    const offset = this.#weekOffset(this.#location, week);
    // The clocks change in this week.
    if (offset !== this.#weekOffset(this.#location, week + 1))
      return this.#location.lookup(BigInt(unix)).offset;
    return offset;
  }

  at(unix: number): LocalTime {
    const date = new Date((unix + this.#offset(unix)) * 1000);
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      weekday: date.getUTCDay(),
    };
  }

  /** The instant of a local time, chosen like in Go when the clocks change then. Days and months may carry over. */
  instant({ year, month, day, hour = 0, minute = 0, second = 0 }: Partial<LocalTime>): number {
    const local = Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second) / 1000;
    const guess = this.#offset(local);
    return guess === 0 ? local : local - this.#offset(local - guess);
  }
}

/** How to look for a time that one field of a schedule allows. */
interface Search {
  matches(local: LocalTime): boolean;
  /** Clears the smaller fields. */
  truncate(time: number, local: LocalTime): number;
  /** Goes to the next value of the field. */
  step(time: number, local: LocalTime): number;
  /** True when a larger field has changed too, so that the search has to start again. */
  hasWrapped(local: LocalTime): boolean;
}

/** A parsed schedule. */
export class CronSchedule {
  readonly #clock: Clock;
  /** From the largest to the smallest field. */
  readonly #searches: readonly Search[];
  readonly #canFire: boolean;

  /** @param fields Minute, hour, day of month, month and day of week. */
  constructor(fields: readonly [string, string, string, string, string], location: Location | undefined) {
    const minutes = parseField(fields[0], MINUTE);
    const hours = parseField(fields[1], HOUR);
    const days = parseField(fields[2], DAY_OF_MONTH);
    const months = parseField(fields[3], MONTH);
    const weekdays = parseField(fields[4], DAY_OF_WEEK);
    const clock = new Clock(location);
    this.#clock = clock;
    this.#canFire = [minutes, hours, days, months, weekdays].every(({ allowed }) => allowed.size > 0);
    this.#searches = [
      {
        matches: ({ month }) => months.allowed.has(month),
        truncate: (_, { year, month }) => clock.instant({ year, month, day: 1 }),
        step: (_, local) => clock.instant({ ...local, month: local.month + 1 }),
        hasWrapped: ({ month }) => month === 1,
      },
      {
        matches: (local) => {
          const day = days.allowed.has(local.day);
          const weekday = weekdays.allowed.has(local.weekday);
          return days.any || weekdays.any ? day && weekday : day || weekday;
        },
        truncate: (_, { year, month, day }) => clock.instant({ year, month, day }),
        step: (time, local) => {
          const next = clock.instant({ ...local, day: local.day + 1 });
          // Back to midnight after a day on which the clocks have changed.
          const { hour } = clock.at(next);
          const midnight = next + (hour > 12 ? 24 - hour : -hour) * 3600;
          // Zones have left out whole days. The original never comes back from a search across one.
          return midnight > time ? midnight : time + 86_400;
        },
        hasWrapped: ({ day }) => day === 1,
      },
      {
        matches: ({ hour }) => hours.allowed.has(hour),
        truncate: (_, { year, month, day, hour }) => clock.instant({ year, month, day, hour }),
        step: (time) => time + 3600,
        hasWrapped: ({ hour }) => hour === 0,
      },
      {
        matches: ({ minute }) => minutes.allowed.has(minute),
        truncate: (time) => Math.floor(time / 60) * 60,
        step: (time) => time + 60,
        hasWrapped: ({ minute }) => minute === 0,
      },
      {
        // Schedules fire at full minutes.
        matches: ({ second }) => second === 0,
        truncate: (time) => time,
        step: (time, { second }) => time + 60 - second,
        hasWrapped: () => true,
      },
    ];
  }

  /**
   * The first time after `after` (both in seconds since 1970) at which the schedule fires. {@link NEVER} when that
   * does not happen within the next five years.
   */
  next(after: number): number {
    if (!this.#canFire) return NEVER;
    let time = after + 1;
    let isTruncated = false;
    const lastYear = this.#clock.at(time).year + 5;
    /** Moves `time` to a value one field allows; `false` when a larger field has changed. */
    const search = (field: Search): boolean => {
      for (let local = this.#clock.at(time); !field.matches(local); ) {
        if (!isTruncated) {
          isTruncated = true;
          time = field.truncate(time, local);
        }
        time = field.step(time, this.#clock.at(time));
        local = this.#clock.at(time);
        if (field.hasWrapped(local)) return false;
      }
      return true;
    };
    while (this.#clock.at(time).year <= lastYear) {
      if (this.#searches.every(search)) return time;
    }
    return NEVER;
  }
}

/** Splits off a `TZ=Europe/Berlin ` prefix. */
function splitLocation(text: string): { rest: string; location: Location | undefined } {
  if (!/^(?:CRON_)?TZ=/.test(text)) return { rest: text, location: undefined };
  const space = text.indexOf(' ');
  // The original panics without a space.
  if (space === -1) throw invalid('expected exactly 5 fields, found 0: []');
  const name = text.slice(text.indexOf('=') + 1, space);
  const location = loadLocation(name, 'UTC');
  if (location === undefined) {
    const isUnsafe = name.includes('..') || /^[/\\]/.test(name);
    const reason = isUnsafe ? 'time: invalid location name' : `unknown time zone ${name}`;
    throw invalid(`provided bad location ${name}: ${reason}`);
  }
  return { rest: trimSpace(text.slice(space)), location: location.name === 'UTC' ? undefined : location };
}

/** Parses a schedule. Throws INVALID_ARGUMENT with the reason of the original. */
export function parseCron(text: string): CronSchedule {
  if (text === '') throw invalid('empty spec string');
  const { rest, location } = splitLocation(text);
  if (rest.startsWith('@')) throw invalid(`parser does not accept descriptors: ${rest}`);
  const fields = trimSpace(rest)
    .split(/[\s\u0085]+/u)
    .filter((field) => field !== '');
  const [minute, hour, day, month, weekday, extra] = fields;
  if (
    minute === undefined ||
    hour === undefined ||
    day === undefined ||
    month === undefined ||
    weekday === undefined ||
    extra !== undefined
  ) {
    throw invalid(`expected exactly 5 fields, found ${fields.length}: [${fields.join(' ')}]`);
  }
  return new CronSchedule([minute, hour, day, month, weekday], location);
}
