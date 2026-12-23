/** `time.Format` and `time.Parse` of Go: layouts written as the reference time `Mon Jan 2 15:04:05 2006`. */
import {
  type CivilTime,
  civilFromEpoch,
  daysFromCivil,
  epochFromCivil,
  fixedZone,
  type Location,
  MONTHS,
  UTC,
  WEEKDAYS,
} from '../jq/civil-time.ts';

/** The layout constants of Go's `time` package. */
export const LAYOUTS = {
  Layout: "01/02 03:04:05PM '06 -0700",
  ANSIC: 'Mon Jan _2 15:04:05 2006',
  UnixDate: 'Mon Jan _2 15:04:05 MST 2006',
  RubyDate: 'Mon Jan 02 15:04:05 -0700 2006',
  RFC822: '02 Jan 06 15:04 MST',
  RFC822Z: '02 Jan 06 15:04 -0700',
  RFC850: 'Monday, 02-Jan-06 15:04:05 MST',
  RFC1123: 'Mon, 02 Jan 2006 15:04:05 MST',
  RFC1123Z: 'Mon, 02 Jan 2006 15:04:05 -0700',
  RFC3339: '2006-01-02T15:04:05Z07:00',
  RFC3339Nano: '2006-01-02T15:04:05.999999999Z07:00',
  Kitchen: '3:04PM',
  Stamp: 'Jan _2 15:04:05',
  StampMilli: 'Jan _2 15:04:05.000',
  StampMicro: 'Jan _2 15:04:05.000000',
  StampNano: 'Jan _2 15:04:05.000000000',
} as const;

const SHORT_MONTHS = MONTHS.map((name) => name.slice(0, 3));
const SHORT_WEEKDAYS = WEEKDAYS.map((name) => name.slice(0, 3));

/** Element texts by first character, longest first. */
const ELEMENTS = new Map<string, readonly string[]>([
  ['J', ['January', 'Jan']],
  ['M', ['Monday', 'Mon', 'MST']],
  ['0', ['01', '02', '03', '04', '05', '06', '002']],
  ['1', ['15', '1']],
  ['2', ['2006', '2']],
  ['_', ['_2', '__2']],
  ['3', ['3']],
  ['4', ['4']],
  ['5', ['5']],
  ['P', ['PM']],
  ['p', ['pm']],
  ['-', ['-070000', '-07:00:00', '-0700', '-07:00', '-07']],
  ['Z', ['Z070000', 'Z07:00:00', 'Z0700', 'Z07:00', 'Z07']],
]);

const FRACTION = /^[.,](?:0+|9+)(?!\d)/;

interface Chunk {
  /** Literal text before the element. */
  prefix: string;
  /** The element as written in the layout, or `''` at the end of the layout. */
  element: string;
  rest: string;
}

function nextChunk(layout: string): Chunk {
  for (let i = 0; i < layout.length; i++) {
    const c = layout.charAt(i);
    const found = (element: string, start = i): Chunk => ({
      prefix: layout.slice(0, start),
      element,
      rest: layout.slice(start + element.length),
    });
    if (c === '.' || c === ',') {
      const [fraction] = FRACTION.exec(layout.slice(i, i + 4096)) ?? [];
      if (fraction !== undefined) return found(fraction);
      continue;
    }
    if (layout.startsWith('_2006', i)) return found('2006', i + 1);
    for (const element of ELEMENTS.get(c) ?? []) {
      if (!layout.startsWith(element, i)) continue;
      // `Janet` and `Month` are words, not elements.
      if ((element === 'Jan' || element === 'Mon') && /^[a-z]/.test(layout.slice(i + 3, i + 4))) continue;
      return found(element);
    }
  }
  return { prefix: layout, element: '', rest: '' };
}

const pad = (value: number, width: number, fill = '0'): string =>
  `${value < 0 ? '-' : ''}${String(Math.abs(value)).padStart(width, fill)}`;

function formatOffset(offset: number, element: string): string {
  if (offset === 0 && element.startsWith('Z')) return 'Z';
  const total = Math.trunc(offset / 60);
  const minutes = Math.abs(total);
  const parts = [`${total < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60), 2)}`];
  if (element.length > 3) parts.push(pad(minutes % 60, 2));
  if (element.length > 6) parts.push(pad(Math.abs(offset) % 60, 2));
  return parts.join(element.includes(':') ? ':' : '');
}

function formatFraction(nanosecond: number, element: string): string {
  const digits = pad(nanosecond, 9).slice(0, element.length - 1);
  if (element.charAt(1) === '0') return element.charAt(0) + digits;
  const trimmed = digits.replace(/0+$/, '');
  return trimmed === '' ? '' : element.charAt(0) + trimmed;
}

function formatElement(time: CivilTime, element: string): string {
  switch (element) {
    case '06':
      return pad(Math.abs(time.year) % 100, 2);
    case '2006':
      return pad(time.year, 4);
    case 'January':
      return MONTHS[time.month - 1] as string;
    case 'Jan':
      return SHORT_MONTHS[time.month - 1] as string;
    case '1':
      return String(time.month);
    case '01':
      return pad(time.month, 2);
    case 'Monday':
      return WEEKDAYS[time.weekday] as string;
    case 'Mon':
      return SHORT_WEEKDAYS[time.weekday] as string;
    case '2':
      return String(time.day);
    case '_2':
      return pad(time.day, 2, ' ');
    case '02':
      return pad(time.day, 2);
    case '__2':
      return pad(time.yearDay, 3, ' ');
    case '002':
      return pad(time.yearDay, 3);
    case '15':
      return pad(time.hour, 2);
    case '3':
      return String(time.hour % 12 || 12);
    case '03':
      return pad(time.hour % 12 || 12, 2);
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
      return time.zone.name || formatOffset(time.zone.offset, '-0700');
    default:
      return /^[.,]/.test(element)
        ? formatFraction(time.nanosecond, element)
        : formatOffset(time.zone.offset, element);
  }
}

/** Formats a moment like `Time.Format`. */
export function formatTime(epochSeconds: number, nanosecond: number, zone: Location, layout: string): string {
  const time = civilFromEpoch(epochSeconds, nanosecond, zone);
  let text = '';
  for (let rest = layout; rest !== ''; ) {
    const chunk = nextChunk(rest);
    text += chunk.prefix;
    if (chunk.element === '') break;
    text += formatElement(time, chunk.element);
    rest = chunk.rest;
  }
  return text;
}

/** Quotes like the errors of Go's `time` package, which show other bytes than printable ASCII in hexadecimal. */
export function quoteAscii(text: string): string {
  let quoted = '';
  for (const char of text) {
    if (char === '"' || char === '\\') quoted += `\\${char}`;
    else if (char < ' ' || char >= '\x80') {
      for (const byte of Buffer.from(char)) quoted += `\\x${byte.toString(16).padStart(2, '0')}`;
    } else quoted += char;
  }
  return `"${quoted}"`;
}

/** A text that does not fit its layout. The message is the one of Go's `time.ParseError`. */
export class TimeParseError extends Error {}

/** The text has no such element. */
class Mismatch extends Error {}
/** The element is there, but its number is too large. */
class OutOfRange extends Error {}

/** Reads the fields of a time from the start of a text. */
class FieldReader {
  rest: string;
  year = 0;
  month = -1;
  day = -1;
  yearDay = -1;
  hour = 0;
  minute = 0;
  second = 0;
  nanosecond = 0;
  isMorning = false;
  isAfternoon = false;
  isUtc = false;
  offset: number | undefined;
  zoneName = '';

  constructor(text: string) {
    this.rest = text;
  }

  private take(pattern: RegExp): RegExpExecArray {
    const match = pattern.exec(this.rest);
    if (match === null) throw new Mismatch();
    this.rest = this.rest.slice(match[0].length);
    return match;
  }

  /** One or two digits, or exactly two. */
  private number(isFixed: boolean): number {
    return Number(this.take(isFixed ? /^\d\d/ : /^\d\d?/)[0]);
  }

  private name(names: readonly string[]): number {
    const index = names.findIndex(
      (name) => this.rest.slice(0, name.length).toLowerCase() === name.toLowerCase(),
    );
    if (index < 0) throw new Mismatch();
    this.rest = this.rest.slice((names[index] as string).length);
    return index;
  }

  /** Skips literal text. A run of spaces matches any number of spaces. */
  skip(literal: string): boolean {
    for (let i = 0; i < literal.length; ) {
      if (literal[i] === ' ') {
        if (this.rest !== '' && this.rest[0] !== ' ') return false;
        while (literal[i] === ' ') i++;
        this.rest = this.rest.replace(/^ +/, '');
        continue;
      }
      if (this.rest[0] !== literal[i]) return false;
      this.rest = this.rest.slice(1);
      i++;
    }
    return true;
  }

  read(element: string, following: string): void {
    switch (element) {
      case '06': {
        // `+7` and `-7` pass as numbers, as in Go.
        const year = Number(this.take(/^(?:\d\d|[+-]\d)/)[0]);
        this.year = year + (year >= 69 ? 1900 : 2000);
        return;
      }
      case '2006':
        this.year = Number(this.take(/^\d{4}/)[0]);
        return;
      case 'Jan':
        this.month = this.name(SHORT_MONTHS) + 1;
        return;
      case 'January':
        this.month = this.name(MONTHS) + 1;
        return;
      case '1':
      case '01':
        this.month = this.number(element === '01');
        if (this.month < 1 || this.month > 12) throw new OutOfRange('month');
        return;
      case 'Mon':
        this.name(SHORT_WEEKDAYS);
        return;
      case 'Monday':
        this.name(WEEKDAYS);
        return;
      case '_2':
        this.rest = this.rest.replace(/^ /, '');
        this.day = this.number(false);
        return;
      case '2':
      case '02':
        this.day = this.number(element === '02');
        return;
      case '__2':
        this.rest = this.rest.replace(/^ {1,2}/, '');
        this.yearDay = Number(this.take(/^\d{1,3}/)[0]);
        return;
      case '002':
        this.yearDay = Number(this.take(/^\d{3}/)[0]);
        return;
      case '15':
        this.hour = this.number(false);
        if (this.hour > 23) throw new OutOfRange('hour');
        return;
      case '3':
      case '03':
        this.hour = this.number(element === '03');
        if (this.hour > 12) throw new OutOfRange('hour');
        return;
      case '4':
      case '04':
        this.minute = this.number(element === '04');
        if (this.minute > 59) throw new OutOfRange('minute');
        return;
      case '5':
      case '05':
        this.second = this.number(element === '05');
        if (this.second > 59) throw new OutOfRange('second');
        // A fraction may follow even if the layout has none.
        if (/^[.,]\d/.test(this.rest) && !/^[.,]/.test(nextChunk(following).element)) this.readFraction();
        return;
      case 'PM':
      case 'pm': {
        const [half] = this.take(element === 'PM' ? /^[AP]M/ : /^[ap]m/);
        if (half.startsWith(element.charAt(0))) this.isAfternoon = true;
        else this.isMorning = true;
        return;
      }
      case 'MST':
        this.readZoneName();
        return;
    }
    if (/^[.,]0/.test(element)) {
      const digits = this.take(new RegExp(`^[.,]\\d{${element.length - 1}}`))[0];
      this.setFraction(digits.slice(1));
    } else if (/^[.,]9/.test(element)) {
      if (/^[.,]\d/.test(this.rest)) this.readFraction();
    } else {
      this.readOffset(element);
    }
  }

  private readFraction(): void {
    this.setFraction(this.take(/^[.,]\d+/)[0].slice(1));
  }

  private setFraction(digits: string): void {
    this.nanosecond = Number(digits.slice(0, 9).padEnd(9, '0'));
  }

  private readOffset(element: string): void {
    if (element.startsWith('Z') && this.rest.startsWith('Z')) {
      this.rest = this.rest.slice(1);
      this.isUtc = true;
      return;
    }
    const digits = element.replace(/^[Z-]/, '').replace(/\d\d/g, '(\\d\\d)');
    const [, sign, hours, minutes = '0', seconds = '0'] = this.take(new RegExp(`^([+-])${digits}`));
    if (Number(seconds) > 60) throw new OutOfRange('time zone offset second');
    if (Number(minutes) > 60) throw new OutOfRange('time zone offset minute');
    if (Number(hours) > 24) throw new OutOfRange('time zone offset hour');
    const offset = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    this.offset = sign === '-' ? 0 - offset : offset;
  }

  private readZoneName(): void {
    if (this.rest.startsWith('UTC')) {
      this.rest = this.rest.slice(3);
      this.isUtc = true;
      return;
    }
    const signed = /^(GMT)?([+-])0*(\d{1,2})(?!\d)/.exec(this.rest);
    if (signed !== null && Number(signed[3]) <= 23) {
      this.zoneName = signed[0];
    } else {
      const [name] =
        /^(?:ChST|MeST|GMT|WITA(?![A-Z])|[A-Z]{4}T(?![A-Z])|[A-Z]{3}T(?![A-Z])|[A-Z]{3}(?![A-Z]))/.exec(
          this.rest,
        ) ?? [undefined];
      if (name === undefined) throw new Mismatch();
      this.zoneName = name;
    }
    this.rest = this.rest.slice(this.zoneName.length);
  }
}

const isLeap = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysIn = (month: number, year: number): number =>
  daysFromCivil(year, month + 1, 1) - daysFromCivil(year, month, 1);

/** A parsed moment with the zone it is shown in. */
export interface ParsedTime {
  epochSeconds: number;
  nanosecond: number;
  /** The zone given to {@link parseTime}, `UTC`, or one made up from the offset or abbreviation in the text. */
  zone: Location;
}

/**
 * Parses a time like `time.ParseInLocation`.
 *
 * @param fallback - zone of texts that name none.
 * @param local - zone used when the offset or abbreviation in the text agrees with it.
 * @throws TimeParseError when the text does not fit the layout.
 */
export function parseTime(layout: string, text: string, fallback: Location, local: Location): ParsedTime {
  const fail = (message: string): never => {
    throw new TimeParseError(`parsing time ${quoteAscii(text)}${message}`);
  };
  const mismatch = (rest: string, element: string): never =>
    fail(` as ${quoteAscii(layout)}: cannot parse ${quoteAscii(rest)} as ${quoteAscii(element)}`);

  const fields = new FieldReader(text);
  for (let rest = layout; ; ) {
    const chunk = nextChunk(rest);
    if (!fields.skip(chunk.prefix)) mismatch(fields.rest, chunk.prefix);
    if (chunk.element === '') {
      if (fields.rest !== '') fail(`: extra text: ${quoteAscii(fields.rest)}`);
      break;
    }
    const before = fields.rest;
    try {
      fields.read(chunk.element, chunk.rest);
    } catch (error) {
      if (error instanceof OutOfRange) fail(`: ${error.message} out of range`);
      if (error instanceof Mismatch) mismatch(before, chunk.element);
      throw error;
    }
    rest = chunk.rest;
  }

  if (fields.isAfternoon && fields.hour < 12) fields.hour += 12;
  else if (fields.isMorning && !fields.isAfternoon && fields.hour === 12) fields.hour = 0;

  let { month, day } = fields;
  const { year, yearDay } = fields;
  if (yearDay >= 0) {
    if (yearDay < 1 || yearDay > (isLeap(year) ? 366 : 365)) fail(': day-of-year out of range');
    const date = civilFromEpoch((daysFromCivil(year, 1, 1) + yearDay - 1) * 86_400, 0, UTC);
    if (month >= 0 && month !== date.month) fail(': day-of-year does not match month');
    if (day >= 0 && day !== date.day) fail(': day-of-year does not match day');
    ({ month, day } = date);
  }
  if (month < 0) month = 1;
  if (day < 0) day = 1;
  if (day < 1 || day > daysIn(month, year)) fail(': day out of range');

  const { hour, minute, second, nanosecond, offset, zoneName } = fields;
  const at = (zone: Location): number => epochFromCivil([year, month, day, hour, minute, second], zone);
  if (fields.isUtc) return { epochSeconds: at(UTC), nanosecond, zone: UTC };
  if (offset !== undefined) {
    const epochSeconds = at(UTC) - offset;
    const here = local(epochSeconds);
    const isLocal = here.offset === offset && (zoneName === '' || here.name === zoneName);
    return { epochSeconds, nanosecond, zone: isLocal ? local : fixedZone(zoneName, offset) };
  }
  if (zoneName !== '') {
    const wall = at(UTC);
    const here = local(wall - local(wall).offset);
    if (here.name === zoneName) return { epochSeconds: wall - here.offset, nanosecond, zone: local };
    // An unknown abbreviation is kept with offset 0. The offset of `GMT+3` is kept, but not applied.
    const hours = zoneName.startsWith('GMT') ? Number(zoneName.slice(3)) : 0;
    return { epochSeconds: wall, nanosecond, zone: fixedZone(zoneName, hours * 3600) };
  }
  return { epochSeconds: at(fallback), nanosecond, zone: fallback };
}
