/** Go's `time` package for templates: times, durations, layouts and zones. */

import { performance } from 'node:perf_hooks';
import { ArgoError } from '../errors.ts';
import type { CallContext } from './context.ts';
import { defineFunction } from './functions.ts';
import { byteSlice, toBytes } from './text.ts';
import {
  ANY,
  GoError,
  type GoField,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  type Value,
} from './values.ts';
import { ZONES } from './zones.ts';

const SECOND = 1_000_000_000n;
const MINUTE = 60n * SECOND;
const HOUR = 60n * MINUTE;
const DAY_SECONDS = 86_400n;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
/** Seconds from the zero `time.Time`, 1 January of year 1, to 1970. */
const ZERO_TIME = -62_135_596_800n;
/** The Gregorian calendar repeats after 400 years. */
const CYCLE_SECONDS = 146_097n * DAY_SECONDS;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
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
] as const;
const short = (name: string): string => name.slice(0, 3);
const SHORT_DAYS = DAYS.map(short);
const SHORT_MONTHS = MONTHS.map(short);

/** `time.RFC3339`. */
export const RFC3339 = '2006-01-02T15:04:05Z07:00';
const RFC3339_NANO = '2006-01-02T15:04:05.999999999Z07:00';

function floorDiv(a: bigint, b: bigint): bigint {
  const quotient = a / b;
  return a % b < 0n ? quotient - 1n : quotient;
}

function floorMod(a: bigint, b: bigint): bigint {
  const rest = a % b;
  return rest < 0n ? rest + b : rest;
}

/** The text of an error that quotes user input the way package `time` does. */
function quoteTime(text: string): string {
  let out = '"';
  for (const byte of toBytes(text)) {
    if (byte >= 0x80 || byte < 0x20) out += `\\x${byte.toString(16).padStart(2, '0')}`;
    else out += (byte === 34 || byte === 92 ? '\\' : '') + String.fromCharCode(byte);
  }
  return `${out}"`;
}

interface ZoneState {
  /** The abbreviation. */
  readonly name: string;
  /** Seconds east of UTC. */
  readonly offset: number;
  /** Whether this is daylight saving time. */
  readonly daylight: boolean;
}

/** A `*time.Location`: a time zone. The local one differs from the zone of the same name, as in Go. */
export class Location extends GoObject {
  readonly type = '*time.Location';
  /** The name Go reports. */
  readonly name: string;
  /** The IANA zone; `undefined` for a fixed offset. */
  readonly #zone: string | undefined;
  readonly #fixed: ZoneState;

  constructor(
    name: string,
    zone: string | undefined,
    fixed: ZoneState = { name, offset: 0, daylight: false },
  ) {
    super();
    this.name = name;
    this.#zone = zone;
    this.#fixed = fixed;
  }

  /** `time.UTC`. */
  static readonly utc = new Location('UTC', undefined);

  /** The abbreviation and the offset in seconds that apply at a Unix time. */
  lookup(unix: bigint): ZoneState {
    if (this.#zone === undefined) return this.#fixed;
    const offset = zoneOffset(this.#zone, unix);
    const entries = zoneTable()
      .get(this.#zone)!
      .filter((entry) => entry.offset === offset);
    const entry = entries.findLast((candidate) => candidate.since <= unix) ?? entries[0];
    return entry ?? { name: 'LMT', offset, daylight: false };
  }

  override fields(): readonly GoField[] {
    return [{ name: 'name', type: 'string', value: this.name }];
  }

  override goString(): string {
    return this.name;
  }

  override toJson(): Value {
    return new GoMap(ANY, []);
  }

  override method(name: string): GoFunction | undefined {
    return name === 'String' ? defineFunction(' -> string', () => this.name) : undefined;
  }

  /** The offset of the zone an abbreviation stands for around a Unix time. */
  lookupName(name: string, unix: bigint): number | undefined {
    if (this.#zone === undefined) return this.#fixed.name === name ? this.#fixed.offset : undefined;
    const candidates = zoneTable()
      .get(this.#zone)!
      .filter((entry) => entry.name === name);
    const active = candidates.find((entry) => this.lookup(unix - BigInt(entry.offset)).name === name);
    if (active !== undefined) return this.lookup(unix - BigInt(active.offset)).offset;
    return candidates[0]?.offset;
  }
}

interface ZoneEntry extends ZoneState {
  readonly since: bigint;
}

let parsedZones: Map<string, readonly ZoneEntry[]> | undefined;

function zoneTable(): Map<string, readonly ZoneEntry[]> {
  if (parsedZones !== undefined) return parsedZones;
  parsedZones = new Map();
  for (const line of ZONES) {
    const [spec = '', ...names] = line.split(' ');
    const entries = spec.split(',').map((part) => {
      const [, name = '', star, minutes, since = MIN_INT64] = /^([^*]+)(\*?)=([^@]+)(?:@(.+))?$/.exec(part)!;
      return { name, offset: Number(minutes) * 60, daylight: star === '*', since: BigInt(since) };
    });
    for (const name of names) parsedZones.set(name, entries);
  }
  return parsedZones;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function zoneOffset(zone: string, unix: bigint): number {
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
    } catch {
      return 0;
    }
    formatters.set(zone, formatter);
  }
  // Dates outside of what `Date` can hold follow the rules of the same year in a nearer cycle.
  const seconds = unix > 8_000_000_000_000n ? floorMod(unix, CYCLE_SECONDS) + CYCLE_SECONDS : unix;
  const milliseconds = Math.max(Number(seconds) * 1000, -8.64e15);
  const text =
    formatter.formatToParts(milliseconds).find((part) => part.type === 'timeZoneName')?.value ?? '';
  const [, sign, hours = 0, minutes = 0, rest = 0] = /GMT([+-])(\d+)(?::(\d+))?(?::(\d+))?/.exec(text) ?? [];
  const offset = Number(hours) * 3600 + Number(minutes) * 60 + Number(rest);
  return sign === '-' ? -offset : offset;
}

/** `time.LoadLocation`; `undefined` for an unknown name. Names are case-sensitive, as in Go. */
export function loadLocation(name: string, localZone: string): Location | undefined {
  if (name === '' || name === 'UTC') return Location.utc;
  if (name === 'Local') return localLocation(localZone);
  return zoneTable().has(name) ? new Location(name, name) : undefined;
}

const locals = new Map<string, Location>();

/** True when `timeZone` can be used as the local zone. */
export function isTimeZone(zone: string): boolean {
  return zone === 'UTC' || zoneTable().has(zone);
}

function localLocation(zone: string): Location {
  let local = locals.get(zone);
  if (local === undefined) {
    // Named after its zone, which is what Go does when `TZ` is set.
    local = new Location(zone, zone === 'UTC' ? undefined : zone);
    locals.set(zone, local);
  }
  return local;
}

interface CivilTime {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 is Sunday. */
  weekday: number;
  /** 1 is 1 January. */
  yearDay: number;
}

function civil(seconds: bigint): CivilTime {
  const days = Number(floorDiv(seconds, DAY_SECONDS));
  const clock = Number(floorMod(seconds, DAY_SECONDS));
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const marchMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const month = marchMonth < 10 ? marchMonth + 3 : marchMonth - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return {
    year,
    month,
    day: dayOfYear - Math.floor((153 * marchMonth + 2) / 5) + 1,
    hour: Math.floor(clock / 3600),
    minute: Math.floor((clock % 3600) / 60),
    second: clock % 60,
    weekday: (((days + 4) % 7) + 7) % 7,
    yearDay: days - Number(daysFromCivil(BigInt(year), 1, 1)) + 1,
  };
}

function daysFromCivil(year: bigint, month: number, day: number): bigint {
  const y = month <= 2 ? year - 1n : year;
  const era = floorDiv(y, 400n);
  const yearOfEra = Number(y - era * 400n);
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097n + BigInt(dayOfEra) - 719_468n;
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysIn(month: number, year: number): number {
  if (month === 2) return isLeap(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

type Clock = readonly [hour: bigint, minute: bigint, second: bigint, nanosecond: bigint];

/** `time.Date`: out-of-range parts carry into the next larger one. */
function dateToTime(year: bigint, month: bigint, day: bigint, clock: Clock, location: Location): GoTime {
  const months = month - 1n;
  const days = daysFromCivil(year + floorDiv(months, 12n), Number(floorMod(months, 12n)) + 1, 1) + day - 1n;
  const [hour, minute, second, nanosecond] = clock;
  const wall = days * DAY_SECONDS + hour * 3600n + minute * 60n + second + floorDiv(nanosecond, SECOND);
  let { offset } = location.lookup(wall);
  if (offset !== 0) ({ offset } = location.lookup(wall - BigInt(offset)));
  return new GoTime(wall - BigInt(offset), Number(floorMod(nanosecond, SECOND)), location);
}

/** `time.Time`. */
export class GoTime extends GoObject {
  readonly type = 'time.Time';
  /** Seconds since 1970. */
  readonly unix: bigint;
  /** 0 to 999,999,999. */
  readonly nanosecond: number;
  readonly location: Location;
  /** The monotonic clock reading that `now` attaches, in nanoseconds. */
  readonly monotonic: bigint | undefined;

  constructor(unix: bigint, nanosecond: number, location: Location, monotonic?: bigint) {
    super();
    this.unix = unix;
    this.nanosecond = nanosecond;
    this.location = location;
    this.monotonic = monotonic;
  }

  /** The zero `time.Time`. */
  // Not `new GoTime`: TypeScript compiles the name to a variable that is not set yet at this point.
  static readonly zero = new this(ZERO_TIME, 0, Location.utc);

  /** The current time. */
  static now(context: CallContext): GoTime {
    const now = context.now();
    const monotonic = context.monotonic();
    return new GoTime(
      floorDiv(now, SECOND),
      Number(floorMod(now, SECOND)),
      localLocation(context.timeZone),
      monotonic,
    );
  }

  /** `time.Unix(seconds, 0)`. */
  static fromUnix(seconds: bigint, context: CallContext): GoTime {
    return new GoTime(seconds, 0, localLocation(context.timeZone));
  }

  /** `Time.In`. */
  in(location: Location): GoTime {
    return new GoTime(this.unix, this.nanosecond, location, this.monotonic);
  }

  /** `Time.Add`, for a duration in nanoseconds. */
  add(duration: bigint): GoTime {
    const nanoseconds = BigInt(this.nanosecond) + duration;
    const monotonic = this.monotonic === undefined ? undefined : this.monotonic + duration;
    return new GoTime(
      this.unix + floorDiv(nanoseconds, SECOND),
      Number(floorMod(nanoseconds, SECOND)),
      this.location,
      monotonic !== undefined && monotonic >= MIN_INT64 && monotonic <= MAX_INT64 ? monotonic : undefined,
    );
  }

  /** `Time.Sub`: the difference in nanoseconds, limited to what an int64 holds. */
  subtract(other: GoTime): bigint {
    const difference =
      this.monotonic !== undefined && other.monotonic !== undefined
        ? this.monotonic - other.monotonic
        : this.#nanoseconds() - other.#nanoseconds();
    return difference < MIN_INT64 ? MIN_INT64 : difference > MAX_INT64 ? MAX_INT64 : difference;
  }

  #nanoseconds(): bigint {
    return this.unix * SECOND + BigInt(this.nanosecond);
  }

  #civil(): CivilTime {
    return civil(this.unix + BigInt(this.location.lookup(this.unix).offset));
  }

  /** `Time.Format`. */
  format(layout: string): string {
    const { name, offset } = this.location.lookup(this.unix);
    const local = civil(this.unix + BigInt(offset));
    let out = '';
    for (let rest = layout; rest !== ''; ) {
      const chunk = nextChunk(rest);
      out += chunk.prefix;
      if (chunk.std === undefined) break;
      out += formatChunk(chunk.std, local, this.nanosecond, name, offset);
      rest = chunk.suffix;
    }
    return out;
  }

  override goString(): string {
    const text = this.format('2006-01-02 15:04:05.999999999 -0700 MST');
    if (this.monotonic === undefined) return text;
    const value = this.monotonic < 0n ? -this.monotonic : this.monotonic;
    const nanoseconds = String(value % SECOND).padStart(9, '0');
    return `${text} m=${this.monotonic < 0n ? '-' : '+'}${value / SECOND}.${nanoseconds}`;
  }

  override goSyntax(): string {
    const { year, month, day, hour, minute, second } = this.#civil();
    const { location: zone } = this;
    const isLocal = locals.get(zone.name) === zone;
    const location =
      zone === Location.utc ? 'time.UTC' : isLocal ? 'time.Local' : `time.Location(${quoteTime(zone.name)})`;
    const clock = `${hour}, ${minute}, ${second}, ${this.nanosecond}`;
    return `time.Date(${year}, time.${MONTHS[month - 1]}, ${day}, ${clock}, ${location})`;
  }

  /** The unexported fields, which comparisons and error messages see. */
  override fields(): readonly GoField[] {
    const flag = this.monotonic === undefined ? 0n : 1n << 63n;
    return [
      { name: 'wall', type: 'uint64', value: new GoInt('uint64', flag | BigInt(this.nanosecond)) },
      { name: 'ext', type: 'int64', value: new GoInt('int64', this.monotonic ?? this.unix - ZERO_TIME) },
      {
        name: 'loc',
        type: '*time.Location',
        value: this.location === Location.utc ? new GoNil('*time.Location') : this.location,
      },
    ];
  }

  override toJson(): Value {
    return this.format(RFC3339_NANO);
  }

  override equals(other: GoObject): boolean {
    return (
      other instanceof GoTime &&
      this.unix === other.unix &&
      this.nanosecond === other.nanosecond &&
      this.location === other.location &&
      this.monotonic === other.monotonic
    );
  }

  /** `Time.Truncate` and `Time.Round`. */
  #multiple(duration: bigint, round: boolean): GoTime {
    const plain = new GoTime(this.unix, this.nanosecond, this.location);
    if (duration <= 0n) return plain;
    const rest = floorMod(this.#nanoseconds() - ZERO_TIME * SECOND, duration);
    return plain.add(round && rest * 2n >= duration ? duration - rest : -rest);
  }

  override method(name: string): GoFunction | undefined {
    const integer = (type: 'int' | 'int64', value: () => bigint | number): GoFunction =>
      type === 'int' ? defineFunction(' -> int', value) : defineFunction(' -> int64', value);
    switch (name) {
      case 'Format':
        return defineFunction('string -> string', (_, layout) => this.format(layout));
      case 'String':
        return defineFunction(' -> string', () => this.goString());
      case 'GoString':
        return defineFunction(' -> string', () => this.goSyntax());
      case 'Unix':
        return integer('int64', () => this.unix);
      case 'UnixMilli':
        return integer('int64', () => floorDiv(this.#nanoseconds(), 1_000_000n));
      case 'UnixMicro':
        return integer('int64', () => floorDiv(this.#nanoseconds(), 1000n));
      case 'UnixNano':
        return integer('int64', () => this.#nanoseconds());
      case 'Year':
        return integer('int', () => this.#civil().year);
      case 'Month':
        return defineFunction(' -> time.Month', () => new GoInt('time.Month', this.#civil().month));
      case 'Weekday':
        return defineFunction(' -> time.Weekday', () => new GoInt('time.Weekday', this.#civil().weekday));
      case 'Day':
        return integer('int', () => this.#civil().day);
      case 'YearDay':
        return integer('int', () => this.#civil().yearDay);
      case 'Hour':
        return integer('int', () => this.#civil().hour);
      case 'Minute':
        return integer('int', () => this.#civil().minute);
      case 'Second':
        return integer('int', () => this.#civil().second);
      case 'Nanosecond':
        return integer('int', () => this.nanosecond);
      case 'Add':
        return defineFunction('duration -> time', (_, duration) => this.add(duration));
      case 'Sub':
        return defineFunction('time -> duration', (_, other) => this.subtract(other));
      case 'AddDate':
        return defineFunction('int, int, int -> time', (_, years, months, days) => {
          const now = this.#civil();
          const clock: Clock = [
            BigInt(now.hour),
            BigInt(now.minute),
            BigInt(now.second),
            BigInt(this.nanosecond),
          ];
          const month = BigInt(now.month) + months;
          return dateToTime(BigInt(now.year) + years, month, BigInt(now.day) + days, clock, this.location);
        });
      case 'After':
        return defineFunction('time -> bool', (_, other) => this.subtract(other) > 0n);
      case 'Before':
        return defineFunction('time -> bool', (_, other) => this.subtract(other) < 0n);
      case 'Equal':
        return defineFunction('time -> bool', (_, other) => this.subtract(other) === 0n);
      case 'Compare':
        return defineFunction('time -> int', (_, other) => Math.sign(Number(this.subtract(other))));
      case 'IsZero':
        return defineFunction(' -> bool', () => this.unix === ZERO_TIME && this.nanosecond === 0);
      case 'IsDST':
        return defineFunction(' -> bool', () => this.location.lookup(this.unix).daylight);
      case 'Location':
        return defineFunction(' -> *time.Location', () => this.location);
      case 'In':
        return defineFunction('*time.Location -> time', (_, location) => {
          if (location instanceof Location) return this.in(location);
          throw new GoError('time: missing Location in call to Time.In');
        });
      case 'MarshalText':
        return defineFunction(' -> bytes', () => toByteSlice(this.format(RFC3339_NANO)));
      case 'MarshalJSON':
        return defineFunction(' -> bytes', () => toByteSlice(`"${this.format(RFC3339_NANO)}"`));
      case 'Date':
      case 'Clock':
        return uncallable(`function ${name} has 3 return values; should be 1 or 2`);
      case 'Zone':
      case 'ISOWeek':
        return uncallable(
          `invalid function signature for ${name}: second return value should be error; is int`,
        );
      case 'ZoneBounds':
        return uncallable(
          `invalid function signature for ${name}: second return value should be error; is time.Time`,
        );
      case 'UTC':
        return defineFunction(' -> time', () => this.in(Location.utc));
      case 'Local':
        return defineFunction(' -> time', (context) => this.in(localLocation(context.timeZone)));
      case 'Truncate':
        return defineFunction('duration -> time', (_, duration) => this.#multiple(duration, false));
      case 'Round':
        return defineFunction('duration -> time', (_, duration) => this.#multiple(duration, true));
      default:
        return undefined;
    }
  }
}

/** Makes a `time.Time` for templates out of a `Date`. `timeZone` is the IANA name of the zone it is shown in. */
export function goTime(date: Date, timeZone = 'UTC'): GoTime {
  const location = loadLocation(timeZone, 'UTC');
  const milliseconds = date.getTime();
  if (location === undefined || Number.isNaN(milliseconds)) {
    const problem = location === undefined ? `unknown time zone ${JSON.stringify(timeZone)}` : 'invalid date';
    throw new ArgoError('INVALID_ARGUMENT', problem);
  }
  const nanoseconds = BigInt(milliseconds) * 1_000_000n;
  return new GoTime(floorDiv(nanoseconds, SECOND), Number(floorMod(nanoseconds, SECOND)), location);
}

/** A method that templates cannot call because it has several results. */
function uncallable(reason: string): GoFunction {
  return new GoFunction([], false, 'any', () => null, reason);
}

function toByteSlice(text: string): GoSlice {
  return new GoSlice(
    'uint8',
    Array.from(toBytes(text), (byte) => new GoInt('uint8', byte)),
  );
}

/** A piece of a layout such as `2006` or `.000`. */
interface Chunk {
  readonly prefix: string;
  /** The layout element; `undefined` when the rest of the layout is literal text. */
  readonly std: string | undefined;
  readonly suffix: string;
}

/**
 * The layout elements. A name of a month or day only counts when no lower-case letter follows, so `Janet` and
 * `Money` are literal text; a run of `0` or `9` after a point only when no other digit follows.
 */
const ELEMENT =
  /January|Jan(?![a-z])|Monday|Mon(?![a-z])|MST|0[1-6]|002|15|1|2006|2|_2006|_2|__2|3|4|5|PM|pm|-070000|-07:00:00|-0700|-07:00|-07|Z070000|Z07:00:00|Z0700|Z07:00|Z07|[.,]0+(?![0-9])|[.,]9+(?![0-9])/;

function nextChunk(layout: string): Chunk {
  const match = ELEMENT.exec(layout);
  if (match === null) return { prefix: layout, std: undefined, suffix: '' };
  const [found] = match;
  // `_2006` is a literal underscore followed by the year.
  const std = found === '_2006' ? '2006' : found;
  return {
    prefix: layout.slice(0, match.index + found.length - std.length),
    std,
    suffix: layout.slice(match.index + found.length),
  };
}

function pad(value: number, width: number): string {
  return (value < 0 ? '-' : '') + String(Math.abs(value)).padStart(width, '0');
}

function formatOffset(std: string, offset: number): string {
  if (offset === 0 && std[0] === 'Z') return 'Z';
  const minutes = Math.trunc(offset / 60);
  const size = Math.abs(minutes);
  const colon = std.includes(':') ? ':' : '';
  let out = (minutes < 0 ? '-' : '+') + pad(Math.floor(size / 60), 2);
  if (std.length > 3) out += colon + pad(size % 60, 2);
  if (/^.07:?00:?00$/.test(std)) out += colon + pad(Math.abs(offset) % 60, 2);
  return out;
}

function formatFraction(std: string, nanosecond: number): string {
  const digits = pad(nanosecond, 9).slice(0, std.length - 1);
  if (std[1] === '0') return std[0]! + digits;
  const trimmed = nanosecond === 0 ? '' : digits.replace(/0+$/, '');
  return trimmed === '' ? '' : std[0]! + trimmed;
}

function formatChunk(std: string, time: CivilTime, nanosecond: number, zone: string, offset: number): string {
  const hour12 = time.hour % 12 === 0 ? 12 : time.hour % 12;
  switch (std) {
    case '2006':
      return pad(time.year, 4);
    case '06':
      return pad(Math.abs(time.year) % 100, 2);
    case 'January':
      return MONTHS[time.month - 1]!;
    case 'Jan':
      return SHORT_MONTHS[time.month - 1]!;
    case '1':
      return String(time.month);
    case '01':
      return pad(time.month, 2);
    case 'Monday':
      return DAYS[time.weekday]!;
    case 'Mon':
      return SHORT_DAYS[time.weekday]!;
    case '2':
      return String(time.day);
    case '_2':
      return String(time.day).padStart(2, ' ');
    case '02':
      return pad(time.day, 2);
    case '__2':
      return String(time.yearDay).padStart(3, ' ');
    case '002':
      return pad(time.yearDay, 3);
    case '15':
      return pad(time.hour, 2);
    case '3':
      return String(hour12);
    case '03':
      return pad(hour12, 2);
    case '4':
      return String(time.minute);
    case '04':
      return pad(time.minute, 2);
    case '5':
      return String(time.second);
    case '05':
      return pad(time.second, 2);
    case 'PM':
      return time.hour >= 12 ? 'PM' : 'AM';
    case 'pm':
      return time.hour >= 12 ? 'pm' : 'am';
    case 'MST':
      return zone === '' ? formatOffset('-0700', offset) : zone;
    default:
      return std[0] === '.' || std[0] === ',' ? formatFraction(std, nanosecond) : formatOffset(std, offset);
  }
}

/** The message of a `time.ParseError` or a duration error. */
export class TimeError extends Error {}

/** Thrown inside the parser when a value does not fit its layout element. */
const BAD = Symbol('bad value for field');

/** `time.ParseInLocation`. Throws a {@link TimeError}. */
export function parseTime(layout: string, value: string, location: Location): GoTime {
  return new TimeParser(layout, value, location).parse();
}

class TimeParser {
  readonly #layout: string;
  readonly #value: string;
  readonly #location: Location;
  #rest: string;
  #year = 0;
  #month = -1;
  #day = -1;
  #yearDay = -1;
  #hour = 0;
  #minute = 0;
  #second = 0;
  #nanosecond = 0;
  #half: 'am' | 'pm' | undefined;
  #isUtc = false;
  #offset: number | undefined;
  #zone = '';

  constructor(layout: string, value: string, location: Location) {
    this.#layout = layout;
    this.#value = value;
    this.#location = location;
    this.#rest = value;
  }

  #cannotParse(value: string, element: string): never {
    const what = `parsing time ${quoteTime(this.#value)} as ${quoteTime(this.#layout)}`;
    throw new TimeError(`${what}: cannot parse ${quoteTime(value)} as ${quoteTime(element)}`);
  }

  #error(message: string): never {
    throw new TimeError(`parsing time ${quoteTime(this.#value)}: ${message}`);
  }

  parse(): GoTime {
    for (let layout = this.#layout; ; ) {
      const { prefix, std, suffix } = nextChunk(layout);
      this.#skip(prefix);
      if (std === undefined) {
        if (this.#rest !== '') this.#error(`extra text: ${quoteTime(this.#rest)}`);
        break;
      }
      const held = this.#rest;
      try {
        const outOfRange = this.#element(std, suffix);
        if (outOfRange !== undefined) this.#error(`${outOfRange} out of range`);
      } catch (error) {
        if (error === BAD) this.#cannotParse(held, std);
        throw error;
      }
      layout = suffix;
    }
    return this.#assemble();
  }

  /** Skips literal text; a space in the layout stands for any number of spaces. */
  #skip(prefix: string): void {
    for (let i = 0; i < prefix.length; ) {
      if (prefix[i] === ' ') {
        if (this.#rest !== '' && this.#rest[0] !== ' ') this.#cannotParse(this.#rest, prefix);
        while (prefix[i] === ' ') i++;
        this.#rest = this.#rest.replace(/^ +/, '');
      } else {
        if (this.#rest[0] !== prefix[i]) this.#cannotParse(this.#rest, prefix);
        this.#rest = this.#rest.slice(1);
        i++;
      }
    }
  }

  #take(length: number): string {
    if (toBytes(this.#rest).length < length) throw BAD;
    const head = byteSlice(this.#rest, 0, length);
    this.#rest = byteSlice(this.#rest, length);
    return head;
  }

  #number(pattern: RegExp): number {
    const match = pattern.exec(this.#rest);
    if (match === null) throw BAD;
    this.#rest = this.#rest.slice(match[0].length);
    return Number(match[0]);
  }

  #twoDigits(std: string): number {
    return this.#number(std[0] === '0' ? /^\d\d/ : /^\d\d?/);
  }

  #name(names: readonly string[]): number {
    const at = names.findIndex(
      (name) => this.#rest.slice(0, name.length).toLowerCase() === name.toLowerCase(),
    );
    if (at < 0) throw BAD;
    this.#rest = this.#rest.slice(names[at]!.length);
    return at;
  }

  /** Reads one element; returns the name of a part that is out of range. */
  #element(std: string, suffix: string): string | undefined {
    switch (std) {
      case '06': {
        const digits = this.#take(2);
        if (!/^(?:\d\d|[+-]\d)$/.test(digits)) throw BAD;
        const year = Number(digits);
        this.#year = year + (year >= 69 ? 1900 : 2000);
        return undefined;
      }
      case '2006': {
        if (!/^\d/.test(this.#rest)) throw BAD;
        const digits = this.#take(4);
        if (!/^\d{4}$/.test(digits)) throw BAD;
        this.#year = Number(digits);
        return undefined;
      }
      case 'Jan':
        this.#month = this.#name(SHORT_MONTHS) + 1;
        return undefined;
      case 'January':
        this.#month = this.#name(MONTHS) + 1;
        return undefined;
      case '1':
      case '01':
        this.#month = this.#twoDigits(std);
        return this.#month < 1 || this.#month > 12 ? 'month' : undefined;
      case 'Mon':
        this.#name(SHORT_DAYS);
        return undefined;
      case 'Monday':
        this.#name(DAYS);
        return undefined;
      case '2':
      case '_2':
      case '02':
        if (std === '_2') this.#rest = this.#rest.replace(/^ /, '');
        this.#day = this.#twoDigits(std);
        return undefined;
      case '__2':
        this.#rest = this.#rest.replace(/^ {1,2}/, '');
        this.#yearDay = this.#number(/^\d{1,3}/);
        return undefined;
      case '002':
        this.#yearDay = this.#number(/^\d{3}/);
        return undefined;
      case '15':
        this.#hour = this.#number(/^\d\d?/);
        return this.#hour > 23 ? 'hour' : undefined;
      case '3':
      case '03':
        this.#hour = this.#twoDigits(std);
        return this.#hour > 12 ? 'hour' : undefined;
      case '4':
      case '04':
        this.#minute = this.#twoDigits(std);
        return this.#minute > 59 ? 'minute' : undefined;
      case '5':
      case '05':
        this.#second = this.#twoDigits(std);
        if (this.#second > 59) return 'second';
        // Fractional seconds may follow even when the layout does not mention them.
        if (!/^[.,][09]/.test(nextChunk(suffix).std ?? ''))
          this.#fraction(/^[.,]\d+/.exec(this.#rest)?.[0] ?? '');
        return undefined;
      case 'PM':
      case 'pm': {
        const half = this.#take(2);
        if (half !== std && half !== (std === 'PM' ? 'AM' : 'am')) throw BAD;
        this.#half = half.toLowerCase() as 'am' | 'pm';
        return undefined;
      }
      case 'MST':
        this.#zoneName();
        return undefined;
      default:
    }
    if (std[0] === '.' || std[0] === ',') {
      if (std[1] === '9') this.#fraction(/^[.,]\d+/.exec(this.#rest)?.[0] ?? '');
      else this.#fraction(this.#exactFraction(std.length));
      return undefined;
    }
    return this.#numericZone(std);
  }

  #exactFraction(length: number): string {
    const found = /^[.,]\d+/.exec(this.#rest)?.[0] ?? '';
    if (found.length < Math.min(length, 10) || this.#rest.length < length) throw BAD;
    return this.#rest.slice(0, length);
  }

  #fraction(text: string): void {
    if (text === '') return;
    this.#nanosecond = Number(text.slice(1, 10).padEnd(9, '0'));
    this.#rest = this.#rest.slice(text.length);
  }

  #numericZone(std: string): string | undefined {
    if (std[0] === 'Z' && this.#rest[0] === 'Z') {
      this.#rest = this.#rest.slice(1);
      this.#isUtc = true;
      return undefined;
    }
    const text = this.#take(std.length);
    if ([...std].some((char, i) => char === ':' && text[i] !== ':')) throw BAD;
    const digits = [...text].filter((_, i) => std[i] !== ':').join('');
    const parts = [digits.slice(1, 3), digits.slice(3, 5) || '00', digits.slice(5, 7) || '00'];
    const invalid = parts.findIndex((part) => !/^\d\d$/.test(part));
    const [hour = 0, minute = 0, second = 0] = parts.map((part, i) =>
      invalid >= 0 && i >= invalid ? 0 : Number(part),
    );
    if (hour > 24) return 'time zone offset hour';
    if (minute > 60) return 'time zone offset minute';
    if (second > 60) return 'time zone offset second';
    const [sign] = text;
    if (invalid >= 0 || (sign !== '+' && sign !== '-')) throw BAD;
    const offset = hour * 3600 + minute * 60 + second;
    this.#offset = sign === '-' ? -offset : offset;
    return undefined;
  }

  #zoneName(): void {
    if (this.#rest.startsWith('UTC')) {
      this.#rest = this.#rest.slice(3);
      this.#isUtc = true;
      return;
    }
    const length = zoneNameLength(this.#rest);
    if (length === 0) throw BAD;
    this.#zone = this.#rest.slice(0, length);
    this.#rest = this.#rest.slice(length);
  }

  #resolveYearDay(): void {
    const year = this.#year;
    const leap = isLeap(year) ? 1 : 0;
    if (this.#yearDay < 1 || this.#yearDay > 365 + leap) this.#error('day-of-year out of range');
    let month = 1;
    let day = this.#yearDay;
    for (; day > daysIn(month, year); month++) day -= daysIn(month, year);
    if (this.#month >= 0 && this.#month !== month) this.#error('day-of-year does not match month');
    if (this.#day >= 0 && this.#day !== day) this.#error('day-of-year does not match day');
    this.#month = month;
    this.#day = day;
  }

  #assemble(): GoTime {
    if (this.#half === 'pm' && this.#hour < 12) this.#hour += 12;
    else if (this.#half === 'am' && this.#hour === 12) this.#hour = 0;
    if (this.#yearDay >= 0) this.#resolveYearDay();
    if (this.#month < 0) this.#month = 1;
    if (this.#day < 0) this.#day = 1;
    if (this.#day < 1 || this.#day > daysIn(this.#month, this.#year)) this.#error('day out of range');

    const at = (location: Location): GoTime =>
      dateToTime(
        BigInt(this.#year),
        BigInt(this.#month),
        BigInt(this.#day),
        [BigInt(this.#hour), BigInt(this.#minute), BigInt(this.#second), BigInt(this.#nanosecond)],
        location,
      );
    if (this.#isUtc) return at(Location.utc);
    if (this.#offset !== undefined) {
      const time = at(Location.utc).add(BigInt(-this.#offset) * SECOND);
      const local = this.#location.lookup(time.unix);
      if (local.offset === this.#offset && (this.#zone === '' || local.name === this.#zone)) {
        return time.in(this.#location);
      }
      return time.in(
        new Location(this.#zone, undefined, { name: this.#zone, offset: this.#offset, daylight: false }),
      );
    }
    if (this.#zone === '') return at(this.#location);
    const time = at(Location.utc);
    const known = this.#location.lookupName(this.#zone, time.unix);
    if (known !== undefined) return time.add(BigInt(-known) * SECOND).in(this.#location);
    const offset = this.#zone.startsWith('GMT') ? Number(this.#zone.slice(3)) * 3600 : 0;
    return time.in(new Location(this.#zone, undefined, { name: this.#zone, offset, daylight: false }));
  }
}

/** How many characters at the start of `value` are a zone abbreviation. */
function zoneNameLength(value: string): number {
  if (/^(?:ChST|MeST)/.test(value)) return 4;
  const signed = (text: string): number => {
    const digits = /^[+-](\d+)/.exec(text);
    return digits !== null && Number(digits[1]) <= 23 ? digits[0].length : 0;
  };
  if (value.startsWith('GMT')) return 3 + signed(value.slice(3));
  if (value.length < 3) return 0;
  if (value[0] === '+' || value[0] === '-') return signed(value);
  const upper = /^[A-Z]{0,6}/.exec(value)![0];
  if (upper.length === 5) return upper[4] === 'T' ? 5 : 0;
  if (upper.length === 4) return upper[3] === 'T' || upper === 'WITA' ? 4 : 0;
  return upper.length === 3 ? 3 : 0;
}

const UNITS: ReadonlyMap<string, bigint> = new Map([
  ['ns', 1n],
  ['us', 1000n],
  ['\u00B5s', 1000n],
  ['\u03BCs', 1000n],
  ['ms', 1_000_000n],
  ['s', SECOND],
  ['m', MINUTE],
  ['h', HOUR],
]);

/** `time.ParseDuration`, in nanoseconds. Throws a {@link TimeError}. */
export function parseDuration(text: string): bigint {
  const invalid = (reason = 'invalid duration'): never => {
    throw new TimeError(`time: ${reason} ${quoteTime(text)}`);
  };
  const limit = 1n << 63n;
  const negative = text[0] === '-';
  let rest = text.replace(/^[+-]/, '');
  if (rest === '0') return 0n;
  if (rest === '') return invalid();
  let total = 0n;
  while (rest !== '') {
    const [number, whole = '', fraction = ''] = /^(\d*)(?:\.(\d*))?/.exec(rest)!;
    if (whole === '' && fraction === '') return invalid();
    if (whole.length > 4000) return invalid();
    const count = BigInt(whole);
    if (count > limit) return invalid();
    rest = rest.slice(number.length);
    const unitText = /^[^.0-9]*/.exec(rest)![0];
    if (unitText === '') return invalid('missing unit in duration');
    rest = rest.slice(unitText.length);
    const unit = UNITS.get(unitText);
    if (unit === undefined) return invalid(`unknown unit ${quoteTime(unitText)} in duration`);
    let value = count * unit;
    if (count > limit / unit) return invalid();
    // Go keeps the digits of the fraction that fit an int64.
    let digits = fraction.slice(0, 19);
    if (digits !== '' && BigInt(digits) > limit) digits = digits.slice(0, 18);
    if (digits !== '' && BigInt(digits) > 0n) {
      value += BigInt(Math.trunc(Number(BigInt(digits)) * (Number(unit) / 10 ** digits.length)));
      if (value > limit) return invalid();
    }
    total += value;
    if (total > limit) return invalid();
  }
  if (negative) return -total;
  return total > MAX_INT64 ? invalid() : total;
}

/** `Duration.String`. */
export function durationToString(duration: bigint): string {
  const size = duration < 0n ? -duration : duration;
  const sign = duration < 0n ? '-' : '';
  const decimal = (value: bigint, digits: number): string => {
    const base = 10n ** BigInt(digits);
    const fraction =
      digits === 0
        ? ''
        : String(value % base)
            .padStart(digits, '0')
            .replace(/0+$/, '');
    return `${value / base}${fraction === '' ? '' : `.${fraction}`}`;
  };
  if (size === 0n) return '0s';
  if (size < 1000n) return `${sign}${size}ns`;
  if (size < 1_000_000n) return `${sign}${decimal(size, 3)}\u00B5s`;
  if (size < SECOND) return `${sign}${decimal(size, 6)}ms`;
  const seconds = `${decimal(size % MINUTE, 9)}s`;
  if (size < MINUTE) return sign + seconds;
  const minutes = `${(size % HOUR) / MINUTE}m${seconds}`;
  return size < HOUR ? sign + minutes : `${sign}${size / HOUR}h${minutes}`;
}

/** `Duration.Round`: halfway values round away from zero. */
export function roundDuration(duration: bigint, multiple: bigint): bigint {
  if (multiple <= 0n) return duration;
  const rest = duration % multiple;
  const size = rest < 0n ? -rest : rest;
  const direction = duration < 0n ? -1n : 1n;
  const rounded = size * 2n < multiple ? duration - rest : duration - rest + direction * multiple;
  return rounded > MAX_INT64 ? MAX_INT64 : rounded < MIN_INT64 ? MIN_INT64 : rounded;
}

/** The result of the `String` method of an integer type; `undefined` for the plain types. */
export function intToString(int: GoInt): string | undefined {
  switch (int.type) {
    case 'time.Duration':
      return durationToString(int.value);
    case 'time.Month':
      return MONTHS[Number(int.value) - 1] ?? `%!Month(${BigInt.asUintN(64, int.value)})`;
    case 'time.Weekday':
      return DAYS[Number(int.value)] ?? `%!Weekday(${BigInt.asUintN(64, int.value)})`;
    default:
      return undefined;
  }
}

/** The methods of `time.Duration`, `time.Month` and `time.Weekday`. */
export function intMethod(int: GoInt, name: string): GoFunction | undefined {
  const text = intToString(int);
  if (text === undefined) return undefined;
  if (name === 'String') return defineFunction(' -> string', () => text);
  if (int.type !== 'time.Duration') return undefined;
  const duration = int.value;
  const inUnits = (unit: bigint): GoFunction =>
    defineFunction(' -> float64', () => Number(duration / unit) + Number(duration % unit) / Number(unit));
  switch (name) {
    case 'Hours':
      return inUnits(HOUR);
    case 'Minutes':
      return inUnits(MINUTE);
    case 'Seconds':
      return inUnits(SECOND);
    case 'Milliseconds':
      return defineFunction(' -> int64', () => duration / 1_000_000n);
    case 'Microseconds':
      return defineFunction(' -> int64', () => duration / 1000n);
    case 'Nanoseconds':
      return defineFunction(' -> int64', () => duration);
    case 'Abs':
      return defineFunction(' -> duration', () =>
        duration === MIN_INT64 ? MAX_INT64 : duration < 0n ? -duration : duration,
      );
    case 'Round':
      return defineFunction('duration -> duration', (_, multiple) => roundDuration(duration, multiple));
    case 'Truncate':
      return defineFunction('duration -> duration', (_, multiple) =>
        multiple <= 0n ? duration : duration - (duration % multiple),
      );
    default:
      return undefined;
  }
}

/** Nanoseconds since the process started: the monotonic clock. */
export function processNanoseconds(): bigint {
  return BigInt(Math.round(performance.now() * 1e6));
}
