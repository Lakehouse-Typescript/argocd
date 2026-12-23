/**
 * The values of Go's `time` package that expressions work with.
 *
 * Methods carry their Go names, because an expression calls them by name: `time.Now().Sub(t).Minutes()`.
 * Which methods an expression may call is decided by the table in `methods.ts`, not by what a class has.
 */
import {
  type CivilTime,
  civilFromEpoch,
  epochFromCivil,
  fixedZone,
  ianaZone,
  isoWeek,
  LOCAL,
  type Location,
  MONTHS,
  UTC,
} from '../jq/civil-time.ts';
import { formatTime, LAYOUTS, parseTime, quoteAscii } from './time-format.ts';

const MAX_INT64 = 2n ** 63n - 1n;
const MIN_INT64 = -(2n ** 63n);
const NANOSECONDS = 1_000_000_000;
const SECOND = 1_000_000_000n;

const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);
const absolute = (value: bigint): bigint => (value < 0n ? -value : value);

/** `d` split into whole units and the rest, as a float. */
const inUnits = (nanoseconds: bigint, unit: bigint): number =>
  Number(nanoseconds / unit) + Number(nanoseconds % unit) / Number(unit);

const UNITS = new Map<string, bigint>([
  ['ns', 1n],
  ['us', 1000n],
  ['\u00b5s', 1000n],
  ['\u03bcs', 1000n],
  ['ms', 1_000_000n],
  ['s', SECOND],
  ['m', 60n * SECOND],
  ['h', 3600n * SECOND],
]);

const LIMIT = 2n ** 63n;

/** A `time.Duration`: a whole number of nanoseconds that wraps around like an `int64`. */
export class GoDuration {
  static readonly MIN: GoDuration = new GoDuration(MIN_INT64);
  static readonly MAX: GoDuration = new GoDuration(MAX_INT64);

  readonly nanoseconds: bigint;

  constructor(nanoseconds: bigint) {
    this.nanoseconds = wrap(nanoseconds);
  }

  /** Parses texts like `1h30m` and `-1.5s`, with the errors of `time.ParseDuration`. */
  static parse(text: string): GoDuration {
    const fail = (message: string): never => {
      throw new Error(`time: ${message} ${quoteAscii(text)}`);
    };
    const unsigned = text.replace(/^[+-]/, '');
    if (unsigned === '0') return new GoDuration(0n);
    if (unsigned === '') fail('invalid duration');
    let total = 0n;
    for (let rest = unsigned; rest !== ''; ) {
      const [number = '', whole = '', fraction = ''] = /^(\d*)(?:\.(\d*))?/.exec(rest) ?? [];
      if (whole === '' && fraction === '') fail('invalid duration');
      if (whole.length > 1000 || BigInt(whole) > LIMIT) fail('invalid duration');
      rest = rest.slice(number.length);
      const [name = ''] = /^[^.\d]+/.exec(rest) ?? [];
      if (name === '') fail('missing unit in duration');
      const unit = UNITS.get(name) ?? fail(`unknown unit ${quoteAscii(name)} in duration`);
      rest = rest.slice(name.length);
      let value = BigInt(whole) * unit;
      // More digits than an int64 holds are ignored.
      let digits = fraction.slice(0, 19);
      if (BigInt(digits) > LIMIT) digits = digits.slice(0, 18);
      value += BigInt(Math.trunc(Number(BigInt(digits)) * (Number(unit) / 10 ** digits.length)));
      total += value;
      if (value > LIMIT || total > LIMIT) fail('invalid duration');
    }
    if (text.startsWith('-')) return new GoDuration(-total);
    return total === LIMIT ? fail('invalid duration') : new GoDuration(total);
  }

  Nanoseconds(): bigint {
    return this.nanoseconds;
  }

  Microseconds(): bigint {
    return this.nanoseconds / 1000n;
  }

  Milliseconds(): bigint {
    return this.nanoseconds / 1_000_000n;
  }

  Seconds(): number {
    return inUnits(this.nanoseconds, SECOND);
  }

  Minutes(): number {
    return inUnits(this.nanoseconds, 60n * SECOND);
  }

  Hours(): number {
    return inUnits(this.nanoseconds, 3600n * SECOND);
  }

  Abs(): GoDuration {
    return this.nanoseconds === MIN_INT64 ? GoDuration.MAX : new GoDuration(absolute(this.nanoseconds));
  }

  Truncate(multiple: GoDuration): GoDuration {
    if (multiple.nanoseconds <= 0n) return this;
    return new GoDuration(this.nanoseconds - (this.nanoseconds % multiple.nanoseconds));
  }

  /** Rounds to the nearest multiple; halves go away from zero. */
  Round(multiple: GoDuration): GoDuration {
    const m = multiple.nanoseconds;
    if (m <= 0n) return this;
    const rest = absolute(this.nanoseconds % m);
    const down = absolute(this.nanoseconds) - rest;
    const rounded = rest * 2n < m ? down : down + m;
    if (this.nanoseconds < 0n) return rounded > LIMIT ? GoDuration.MIN : new GoDuration(-rounded);
    return rounded > MAX_INT64 ? GoDuration.MAX : new GoDuration(rounded);
  }

  /** Like `1h30m0s`, `1.5s` or `20ms`. */
  String(): string {
    const total = absolute(this.nanoseconds);
    const sign = this.nanoseconds < 0n ? '-' : '';
    if (total === 0n) return '0s';
    if (total < SECOND) {
      const [unit, name] =
        total < 1000n ? [1n, 'ns'] : total < 1_000_000n ? [1000n, '\u00b5s'] : [1_000_000n, 'ms'];
      return `${sign}${decimal(total, unit)}${name}`;
    }
    const minutes = total / (60n * SECOND);
    let text = `${decimal(total % (60n * SECOND), SECOND)}s`;
    if (minutes > 0n) text = `${minutes % 60n}m${text}`;
    if (minutes >= 60n) text = `${minutes / 60n}h${text}`;
    return sign + text;
  }

  toString(): string {
    return this.String();
  }

  /** Like Go, which encodes a duration as its nanoseconds. */
  toJSON(): number {
    return Number(this.nanoseconds);
  }
}

/** `value / unit` with all its decimals. `unit` is a power of ten. */
function decimal(value: bigint, unit: bigint): string {
  const fraction = String(value % unit)
    .padStart(String(unit).length - 1, '0')
    .replace(/0+$/, '');
  return `${value / unit}${fraction === '' || unit === 1n ? '' : `.${fraction}`}`;
}

/** A `*time.Location`: a time zone with its name. */
export class GoLocation {
  static readonly UTC: GoLocation = new GoLocation('UTC', UTC);
  /** The zone of this process. */
  static readonly Local: GoLocation = new GoLocation('Local', LOCAL);

  readonly name: string;
  readonly zoneAt: Location;

  constructor(name: string, zoneAt: Location) {
    this.name = name;
    this.zoneAt = zoneAt;
  }

  /** Finds a zone of the IANA database, with the errors of `time.LoadLocation`. */
  static load(name: string): GoLocation {
    if (name === '' || name === 'UTC') return GoLocation.UTC;
    if (name === 'Local') return GoLocation.Local;
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) {
      throw new Error('time: invalid location name');
    }
    try {
      // `Intl` ignores case and accepts offsets such as `+01:00`; the database does neither.
      if (/^[A-Z][A-Za-z]*(?:[/_+-][A-Za-z0-9]+)*\d*$/.test(name) && !/[/][a-z]/.test(name)) {
        return new GoLocation(name, ianaZone(name));
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    throw new Error(`unknown time zone ${name}`);
  }

  String(): string {
    return this.name;
  }

  toString(): string {
    return this.name;
  }

  toJSON(): object {
    return {};
  }
}

/** The zone a location function belongs to, for the zones that have a name of their own. */
function locationOf(zone: Location, known: readonly GoLocation[], epochSeconds: number): GoLocation {
  const found = [...known, GoLocation.UTC, GoLocation.Local].find(({ zoneAt }) => zoneAt === zone);
  return found ?? new GoLocation(zone(epochSeconds).name, zone);
}

/** A `time.Time`: a moment, with the zone it is shown in. */
export class GoTime {
  /** Seconds since 1970, rounded down. */
  readonly epochSeconds: number;
  /** 0 to 999,999,999. */
  readonly nanosecond: number;
  readonly location: GoLocation;

  constructor(epochSeconds: number, nanosecond = 0, location: GoLocation = GoLocation.UTC) {
    this.epochSeconds = epochSeconds;
    this.nanosecond = nanosecond;
    this.location = location;
  }

  static now(location: GoLocation = GoLocation.Local): GoTime {
    return GoTime.fromDate(new Date(), location);
  }

  static fromDate(date: Date, location: GoLocation = GoLocation.UTC): GoTime {
    const milliseconds = date.getTime();
    const seconds = Math.floor(milliseconds / 1000);
    return new GoTime(seconds, (milliseconds - seconds * 1000) * 1_000_000, location);
  }

  /**
   * Parses a text by a layout, like `time.Parse` or, with a location, `time.ParseInLocation`.
   * Throws an `Error` with Go's message when the text does not fit.
   */
  static parse(layout: string, text: string, location?: GoLocation): GoTime {
    const fallback = location ?? GoLocation.UTC;
    const local = location ?? GoLocation.Local;
    const { epochSeconds, nanosecond, zone } = parseTime(layout, text, fallback.zoneAt, local.zoneAt);
    return new GoTime(epochSeconds, nanosecond, locationOf(zone, [fallback, local], epochSeconds));
  }

  private civil(): CivilTime {
    return civilFromEpoch(this.epochSeconds, this.nanosecond, this.location.zoneAt);
  }

  private plusNanoseconds(nanoseconds: bigint): GoTime {
    const total = BigInt(this.nanosecond) + nanoseconds;
    const rest = Number(((total % SECOND) + SECOND) % SECOND);
    const seconds = Number((total - BigInt(rest)) / SECOND);
    return new GoTime(this.epochSeconds + seconds, rest, this.location);
  }

  Add(duration: GoDuration): GoTime {
    return this.plusNanoseconds(duration.nanoseconds);
  }

  AddDate(years: number, months: number, days: number): GoTime {
    const { year, month, day, hour, minute, second } = this.civil();
    const seconds = epochFromCivil(
      [year + years, month + months, day + days, hour, minute, second],
      this.location.zoneAt,
    );
    if (!Number.isSafeInteger(seconds)) throw new RangeError('time: date out of range');
    return new GoTime(seconds, this.nanosecond, this.location);
  }

  /** The time from `other` to this one, limited to what a duration can hold. */
  Sub(other: GoTime): GoDuration {
    const seconds = BigInt(this.epochSeconds) - BigInt(other.epochSeconds);
    const nanoseconds = seconds * SECOND + BigInt(this.nanosecond - other.nanosecond);
    if (nanoseconds > MAX_INT64) return GoDuration.MAX;
    return nanoseconds < MIN_INT64 ? GoDuration.MIN : new GoDuration(nanoseconds);
  }

  Compare(other: GoTime): number {
    const difference = this.epochSeconds - other.epochSeconds || this.nanosecond - other.nanosecond;
    return Math.sign(difference);
  }

  After(other: GoTime): boolean {
    return this.Compare(other) > 0;
  }

  Before(other: GoTime): boolean {
    return this.Compare(other) < 0;
  }

  /** True for the same moment, whatever the zones. */
  Equal(other: GoTime): boolean {
    return this.Compare(other) === 0;
  }

  /** True for the zero value, January 1 of year 1. */
  IsZero(): boolean {
    return this.epochSeconds === -62_135_596_800 && this.nanosecond === 0;
  }

  Year(): number {
    return this.civil().year;
  }

  /** 1 to 12. */
  Month(): number {
    return this.civil().month;
  }

  Day(): number {
    return this.civil().day;
  }

  Hour(): number {
    return this.civil().hour;
  }

  Minute(): number {
    return this.civil().minute;
  }

  Second(): number {
    return this.civil().second;
  }

  Nanosecond(): number {
    return this.nanosecond;
  }

  /** 0 is Sunday. */
  Weekday(): number {
    return this.civil().weekday;
  }

  YearDay(): number {
    return this.civil().yearDay;
  }

  /** The year and week of ISO 8601. */
  ISOWeek(): { year: number; week: number } {
    return isoWeek(this.civil());
  }

  Unix(): number {
    return this.epochSeconds;
  }

  UnixMilli(): bigint {
    return this.unixNanoseconds() / 1_000_000n - this.roundsDown(1_000_000n);
  }

  UnixMicro(): bigint {
    return this.unixNanoseconds() / 1000n - this.roundsDown(1000n);
  }

  UnixNano(): bigint {
    return wrap(this.unixNanoseconds());
  }

  private unixNanoseconds(): bigint {
    return BigInt(this.epochSeconds) * SECOND + BigInt(this.nanosecond);
  }

  private roundsDown(unit: bigint): bigint {
    const total = this.unixNanoseconds();
    return total < 0n && total % unit !== 0n ? 1n : 0n;
  }

  UTC(): GoTime {
    return this.In(GoLocation.UTC);
  }

  Local(): GoTime {
    return this.In(GoLocation.Local);
  }

  In(location: GoLocation): GoTime {
    return new GoTime(this.epochSeconds, this.nanosecond, location);
  }

  Location(): GoLocation {
    return this.location;
  }

  /** Name and offset of the zone in force. */
  Zone(): { name: string; offset: number } {
    return this.location.zoneAt(this.epochSeconds);
  }

  /** True when the zone is ahead of its offset in the other half of the year. */
  IsDST(): boolean {
    const { year } = this.civil();
    const offsets = [1, 7].map((month) => {
      const start = epochFromCivil([year, month, 1, 0, 0, 0], this.location.zoneAt);
      return this.location.zoneAt(start).offset;
    });
    return this.Zone().offset > Math.min(...offsets);
  }

  /** Nanoseconds since the last multiple of `unit` since year 1. */
  private rest(unit: bigint): bigint {
    const total = this.unixNanoseconds() + 62_135_596_800n * SECOND;
    return ((total % unit) + unit) % unit;
  }

  Truncate(multiple: GoDuration): GoTime {
    if (multiple.nanoseconds <= 0n) return this;
    return this.plusNanoseconds(-this.rest(multiple.nanoseconds));
  }

  Round(multiple: GoDuration): GoTime {
    if (multiple.nanoseconds <= 0n) return this;
    const rest = this.rest(multiple.nanoseconds);
    return this.plusNanoseconds(rest * 2n < multiple.nanoseconds ? -rest : multiple.nanoseconds - rest);
  }

  /** Formats by a layout such as {@link LAYOUTS}`.RFC3339`. */
  Format(layout: string): string {
    return formatTime(this.epochSeconds, this.nanosecond, this.location.zoneAt, layout);
  }

  String(): string {
    return this.Format('2006-01-02 15:04:05.999999999 -0700 MST');
  }

  GoString(): string {
    const { year, month, day, hour, minute, second } = this.civil();
    const { location } = this;
    const zone =
      location === GoLocation.UTC
        ? 'time.UTC'
        : location === GoLocation.Local
          ? 'time.Local'
          : `time.Location(${quoteAscii(location.name)})`;
    const name = `time.${MONTHS[month - 1]}`;
    return `time.Date(${[year, name, day, hour, minute, second, this.nanosecond, zone].join(', ')})`;
  }

  toDate(): Date {
    return new Date(this.epochSeconds * 1000 + Math.floor(this.nanosecond / 1_000_000));
  }

  toString(): string {
    return this.String();
  }

  /** RFC 3339 with nanoseconds, like Go. */
  toJSON(): string {
    return this.Format(LAYOUTS.RFC3339Nano);
  }
}

/** A `time.FixedZone`. */
export const fixedLocation = (name: string, offsetSeconds: number): GoLocation =>
  new GoLocation(name, fixedZone(name, offsetSeconds));

const nanoseconds = (count: number): GoDuration => new GoDuration(BigInt(Math.round(count * NANOSECONDS)));

/** The duration constants of Go's `time` package. */
export const DURATIONS = {
  Nanosecond: new GoDuration(1n),
  Microsecond: new GoDuration(1000n),
  Millisecond: new GoDuration(1_000_000n),
  Second: nanoseconds(1),
  Minute: nanoseconds(60),
  Hour: nanoseconds(3600),
} as const;

export { LAYOUTS };
