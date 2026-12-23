/** `strftime` and `strptime` with the directives, flags and error messages of github.com/itchyny/timefmt-go. */
import {
  type CivilTime,
  civilFromEpoch,
  daysFromCivil,
  epochFromCivil,
  fixedZone,
  isoWeek,
  LOCAL,
  type Location,
  MONTHS,
  UTC,
  WEEKDAYS,
} from './civil-time.ts';
import { quote, quoteCharacter } from './go-strings.ts';

const SHORT_MONTHS = MONTHS.map((name) => name.slice(0, 3));
const SHORT_WEEKDAYS = WEEKDAYS.map((name) => name.slice(0, 3));

/** Directives that stand for several others. Letters are directives, everything else is literal. */
const COMPOUND = new Map([
  ['c', 'a b e H:M:S Y'],
  ['+', 'a b e H:M:S Z Y'],
  ['v', 'e-b-Y'],
  ['r', 'I:M:S p'],
  ['F', 'Y-m-d'],
  ['D', 'm/d/y'],
  ['x', 'm/d/y'],
  ['T', 'H:M:S'],
  ['X', 'H:M:S'],
  ['R', 'H:M'],
]);

/** How to fill a field up to its width; `isExplicit` when a flag asked for it. */
interface Padding {
  char: '0' | ' ' | '';
  isExplicit: boolean;
}

const ZEROS: Padding = { char: '0', isExplicit: false };

interface Field {
  width: number;
  padding: Padding;
  upper: boolean;
  swap: boolean;
}

/** Pads a number; the sign stays in front of zeros. */
function padNumber(value: number, width: number, { char }: Padding): string {
  const digits = String(value);
  const fill = char.repeat(Math.max(width - digits.length, 0));
  return char === '0' && digits.startsWith('-') ? `-${fill}${digits.slice(1)}` : fill + digits;
}

function padText(text: string, { width, padding, upper, swap }: Field): string {
  const char = padding.isExplicit || padding.char === '' ? padding.char : ' ';
  const fill = char.repeat(Math.max(width - text.length, 0));
  const isUpperCase = text.charAt(1) < 'a';
  if (swap && isUpperCase) return fill + text.toLowerCase();
  return fill + (swap || upper ? text.toUpperCase() : text);
}

const plainText = (text: string, field: Field): string =>
  padText(text, { ...field, upper: false, swap: false });

/** Formats a time like C's `strftime`. */
export function formatTime(time: CivilTime, format: string): string {
  let out = '';
  for (let i = 0; i < format.length; i++) {
    if (format[i] !== '%') {
      out += format[i];
      continue;
    }
    const start = i++;
    const field: Field = { width: 0, padding: ZEROS, upper: false, swap: false };
    let hasWidth = false;
    flags: for (; i < format.length; i++) {
      const c = format[i] as string;
      switch (c) {
        case '-':
          field.padding = { char: '', isExplicit: true };
          break;
        case '_':
          field.padding = { char: ' ', isExplicit: true };
          break;
        case '0':
          field.padding = { char: '0', isExplicit: true };
          break;
        case '^':
          field.upper = true;
          break;
        case '#':
          field.swap = true;
          break;
        default: {
          if (c < '1' || c > '9') break flags;
          const digits = /^\d+/.exec(format.slice(i, i + 8))?.[0] ?? '';
          let end = i + digits.length;
          while (/\d/.test(format.charAt(end))) end++;
          field.width = Math.min(Number(digits), 1024);
          hasWidth = true;
          if (field.padding.char === '') field.padding = { char: ' ', isExplicit: true };
          i = end - 1;
        }
      }
    }
    // A directive that is cut off or unknown is copied.
    if (i >= format.length) {
      const width = hasWidth ? field.width : 0;
      return out + (format.length - start === 1 ? '%' : plainText(format.slice(start), { ...field, width }));
    }
    if (format[i] === ':') {
      let colons = 0;
      while (format[i] === ':') {
        colons++;
        i++;
      }
      if (format[i] === 'z' && colons <= 3) {
        out += formatOffset(time.zone.offset, colons, field);
      } else {
        const end = format[i] === 'z' ? i + 1 : i;
        out += plainText(format.slice(start, end), field);
        i = end - 1;
      }
      continue;
    }
    const directive = format[i] as string;
    const compound = COMPOUND.get(directive);
    if (compound !== undefined) {
      const inner: Field = {
        width: 0,
        padding: ZEROS,
        upper: field.upper,
        swap: 'c+vr'.includes(directive) ? false : field.swap,
      };
      for (const part of compound) out += formatDirective(time, part, inner) ?? part;
    } else {
      out +=
        formatDirective(time, directive, field) ??
        plainText(format.slice(start, i), { ...field, width: field.width - 1 }) + directive;
    }
  }
  return out;
}

function formatDirective(time: CivilTime, directive: string, field: Field): string | undefined {
  const { padding, width } = field;
  const number = (value: number, minimum: number, fill = padding): string =>
    padNumber(value, Math.max(width, minimum), fill);
  const spaced = padding.isExplicit ? padding : { char: ' ' as const, isExplicit: false };
  switch (directive) {
    case 'Y':
      return padNumber(time.year, width || 4, padding);
    case 'G':
      return padNumber(isoWeek(time).year, width || 4, padding);
    case 'y':
      return number(Math.abs(time.year % 100), 2);
    case 'g':
      return number(Math.abs(isoWeek(time).year % 100), 2);
    case 'C': {
      const century = Math.trunc(time.year / 100);
      if (time.year < 0 && century === 0) return `${number(-1, 2).slice(0, -1)}0`;
      return number(century, 2);
    }
    case 'm':
      return number(time.month, 2);
    case 'B':
      return padText(MONTHS[time.month - 1] as string, field);
    case 'b':
    case 'h':
      return padText(SHORT_MONTHS[time.month - 1] as string, field);
    case 'A':
      return padText(WEEKDAYS[time.weekday] as string, field);
    case 'a':
      return padText(SHORT_WEEKDAYS[time.weekday] as string, field);
    case 'w':
      return padNumber(time.weekday, width, padding);
    case 'u':
      return padNumber(time.weekday || 7, width, padding);
    case 'V':
      return number(isoWeek(time).week, 2);
    case 'U':
      return number(Math.floor((time.yearDay + 6 - time.weekday) / 7), 2);
    case 'W':
      return number(Math.floor((time.yearDay + (time.weekday > 0 ? 7 - time.weekday : 0)) / 7), 2);
    case 'd':
      return number(time.day, 2);
    case 'e':
      return number(time.day, 2, spaced);
    case 'j':
      return number(time.yearDay, 3);
    case 'H':
      return number(time.hour, 2);
    case 'k':
      return number(time.hour, 2, spaced);
    case 'I':
      return number(time.hour % 12 || 12, 2);
    case 'l':
      return number(time.hour % 12 || 12, 2, spaced);
    case 'p':
      return padText(time.hour < 12 ? 'AM' : 'PM', field);
    case 'P':
      return padText(time.hour < 12 ? 'AM' : 'PM', { ...field, swap: !(field.upper || field.swap) });
    case 'M':
      return number(time.minute, 2);
    case 'S':
      return number(time.second, 2);
    case 's':
      return padNumber(time.epochSeconds, width, spaced);
    case 'f':
      return padNumber(Math.floor(time.nanosecond / 1000), width || 6, padding);
    case 'Z':
      return time.zone.name === ''
        ? formatOffset(time.zone.offset, 0, field)
        : padText(time.zone.name, field);
    case 'z':
      return formatOffset(time.zone.offset, 0, field);
    case 't':
      return plainText('\t', field);
    case 'n':
      return plainText('\n', field);
    case '%':
      return plainText('%', field);
    default:
      return undefined;
  }
}

/** `+hhmm`; with one colon `+hh:mm`, with two `+hh:mm:ss`, with three only the parts that are not zero. */
function formatOffset(offset: number, colons: number, { width, padding }: Field): string {
  const sign = offset < 0 ? '-' : '+';
  const seconds = Math.abs(offset);
  const rest = seconds % 3600;
  const pad = (value: number): string => String(value).padStart(2, '0');
  const separator = colons === 0 ? '' : ':';
  let tail = '';
  if (colons <= 2 || rest !== 0) {
    tail = separator + pad(Math.floor(rest / 60));
    if (colons === 2 || (colons === 3 && rest % 60 !== 0)) tail += `:${pad(rest % 60)}`;
  }
  const hours = String(Math.floor(seconds / 3600));
  const body = (padding.char === '' ? hours : hours.padStart(2, '0')) + tail;
  const fill = Math.max(width - 1 - body.length, 0);
  if (padding.char !== ' ') return sign + padding.char.repeat(fill) + body;
  // With spaces, the sign stands right before the first digit.
  const digits = body.replace(/^0(?=\d)/, '');
  return `${' '.repeat(fill + body.length - digits.length)}${sign}${digits}`;
}

/** The first message of a failed parse, without the text and the format it is about. */
class ParseFailure extends Error {}

const cannotParse = (directive: string): ParseFailure => new ParseFailure(`cannot parse "%${directive}"`);

/** Reads a time like C's `strptime`. Returns seconds since the epoch, or a message. */
export function parseTime(source: string, format: string): number | string {
  try {
    return new TimeParser(source, format).parse();
  } catch (error) {
    if (!(error instanceof ParseFailure)) throw error;
    return `failed to parse ${quote(source)} with ${quote(format)}: ${error.message}`;
  }
}

class TimeParser {
  private readonly source: string;
  private readonly format: string;
  /** Position in the source. */
  private at = 0;

  private year = 1900;
  private month = 1;
  private day = 0;
  private hour = 0;
  private minute = 0;
  private second = 0;
  private nanosecond = 0;
  private century = -1;
  private week = 0;
  /** 1 is Sunday, 0 is unknown. */
  private weekday = 0;
  /** First day of the weeks that `week` counts: Sunday (0), Monday (1), or Thursday (4) for ISO weeks. */
  private weekStart = -1;
  private yearDay = 0;
  private isAfternoon = false;
  private hasIsoYear = false;
  private hasZoneName = false;
  private hasZoneOffset = false;
  private location: Location = UTC;

  constructor(source: string, format: string) {
    this.source = source;
    this.format = format;
  }

  parse(): number {
    const { format } = this;
    for (let i = 0; i < format.length; i++) {
      if (format[i] !== '%') {
        this.literal(format[i] as string);
        continue;
      }
      if (++i === format.length) throw new ParseFailure('stray "%"');
      if (format[i] === ':') {
        let colons = 0;
        while (format[i] === ':' && colons < 3) {
          colons++;
          i++;
        }
        if (format[i] !== 'z') throw new ParseFailure(`expected 'z' after "%${':'.repeat(colons)}"`);
        this.offset(colons);
        continue;
      }
      const directive = format[i] as string;
      const compound = COMPOUND.get(directive);
      if (compound !== undefined) {
        for (const part of compound) if (!this.directive(part)) this.literal(part);
      } else if (!this.directive(directive)) {
        throw new ParseFailure(`unexpected format "%${directive}"`);
      }
    }
    if (this.at < this.source.length) {
      throw new ParseFailure(`unparsed string ${quote(this.source.slice(this.at))}`);
    }
    return this.finish();
  }

  private finish(): number {
    if (this.isAfternoon) this.hour += 12;
    if (this.century >= 0) this.year = this.century * 100 + (this.year % 100);
    if (this.day > 0) return this.epoch(this.year, this.month, this.day);
    if (this.yearDay > 0) {
      if (this.hasIsoYear) throw new ParseFailure('use "%Y" to parse non-ISO year for "%j"');
      return this.epoch(this.year, 1, this.yearDay);
    }
    if (this.weekStart < 0) return this.epoch(this.year, this.month, 1);
    if (this.weekStart === 4 && !this.hasIsoYear) {
      throw new ParseFailure('use "%G" to parse ISO year for "%V"');
    }
    if (this.weekStart !== 4 && this.hasIsoYear) {
      throw new ParseFailure('use "%Y" to parse non-ISO year for "%U" or "%W"');
    }
    const week = this.week + (this.weekStart > 0 && this.weekday === 1 ? 1 : 0);
    const days = daysFromCivil(this.year, 1, -this.weekStart);
    const { weekday } = civilFromEpoch(days * 86_400, 0, UTC);
    return this.epoch(this.year, 1, -this.weekStart + week * 7 - weekday + this.weekday - 1);
  }

  private epoch(year: number, month: number, day: number): number {
    const fields = [year, month, day, this.hour, this.minute, this.second] as const;
    return epochFromCivil(fields, this.location) + this.nanosecond / 1e9;
  }

  private literal(expected: string): void {
    if (this.source[this.at] !== expected) throw new ParseFailure(`expected ${quoteCharacter(expected)}`);
    this.at++;
  }

  private sign(): number {
    if (this.source[this.at] !== '-') return 1;
    this.at++;
    return -1;
  }

  private digits(size: number): string {
    const digits = /^[0-9]*/.exec(this.source.slice(this.at, this.at + size))?.[0] ?? '';
    this.at += digits.length;
    return digits;
  }

  private number(size: number, minimum: number, maximum: number, directive: string): number {
    const digits = this.digits(size);
    const value = Number(digits);
    if (digits === '' || value < minimum || value > maximum) throw cannotParse(directive);
    return value;
  }

  /** Position of the first name the source continues with, counted from 1; ignores case. */
  private name(names: readonly string[], directive: string): number {
    const found = names.findIndex(
      (name) => this.source.slice(this.at, this.at + name.length).toLowerCase() === name.toLowerCase(),
    );
    if (found < 0) throw cannotParse(directive);
    this.at += (names[found] as string).length;
    return found + 1;
  }

  private skipOneSpace(): void {
    if (this.source[this.at] === ' ') this.at++;
  }

  /** Reads one directive; returns false when there is no such directive. */
  private directive(directive: string): boolean {
    switch (directive) {
      case 'G':
      case 'Y': {
        this.hasIsoYear ||= directive === 'G';
        const sign = this.sign();
        this.year = sign * this.number(4, 0, 9999, directive);
        return true;
      }
      case 'g':
      case 'y': {
        this.hasIsoYear ||= directive === 'g';
        const year = this.number(2, 0, 99, directive);
        this.year = year + (year < 69 ? 2000 : 1900);
        return true;
      }
      case 'C':
        if (this.sign() < 0) throw new ParseFailure('negative century is not supported for "%C"');
        this.century = this.number(2, 0, 99, 'C');
        return true;
      case 'm':
        this.month = this.number(2, 1, 12, 'm');
        return true;
      case 'B':
        this.month = this.name(MONTHS, 'B');
        return true;
      case 'b':
      case 'h':
        this.month = this.name(SHORT_MONTHS, directive);
        return true;
      case 'A':
        this.weekday = this.name(WEEKDAYS, 'A');
        return true;
      case 'a':
        this.weekday = this.name(SHORT_WEEKDAYS, 'a');
        return true;
      case 'w':
        this.weekday = this.number(1, 0, 6, 'w') + 1;
        return true;
      case 'u':
        this.weekday = (this.number(1, 1, 7, 'u') % 7) + 1;
        return true;
      case 'V':
      case 'U':
      case 'W':
        this.week = this.number(2, directive === 'V' ? 1 : 0, 53, directive);
        this.weekStart = directive === 'V' ? 4 : directive === 'U' ? 0 : 1;
        this.weekday ||= directive === 'U' ? 1 : 2;
        return true;
      case 'e':
      case 'd':
        if (directive === 'e') this.skipOneSpace();
        this.day = this.number(2, 1, 31, directive);
        return true;
      case 'j':
        this.yearDay = this.number(3, 1, 366, 'j');
        return true;
      case 'k':
      case 'H':
        if (directive === 'k') this.skipOneSpace();
        this.hour = this.number(2, 0, 23, directive);
        return true;
      case 'l':
      case 'I':
        if (directive === 'l') this.skipOneSpace();
        this.hour = this.number(2, 1, 12, directive) % 12;
        return true;
      case 'P':
      case 'p':
        this.isAfternoon = this.name(['AM', 'PM'], directive) === 2;
        return true;
      case 'M':
        this.minute = this.number(2, 0, 59, 'M');
        return true;
      case 'S':
        this.second = this.number(2, 0, 60, 'S');
        return true;
      case 's': {
        const sign = this.sign();
        const seconds = this.number(19, 0, Number.POSITIVE_INFINITY, 's');
        const time = civilFromEpoch(sign * seconds, 0, UTC);
        this.year = time.year;
        this.month = time.month;
        this.day = time.day;
        this.hour = time.hour;
        this.minute = time.minute;
        this.second = time.second;
        return true;
      }
      case 'f': {
        const start = this.at;
        const value = this.number(6, 0, 999_999, 'f');
        this.nanosecond = value * 10 ** (6 - (this.at - start)) * 1000;
        return true;
      }
      case 'Z':
        this.zoneName();
        return true;
      case 'z':
        this.offset(0);
        return true;
      case 't':
      case 'n': {
        const spaces = /^[ \t-\r]*/.exec(this.source.slice(this.at))?.[0] ?? '';
        if (spaces === '') throw new ParseFailure(`expected a space for "%${directive}"`);
        this.at += spaces.length;
        return true;
      }
      case '%':
        this.literal('%');
        return true;
      default:
        return false;
    }
  }

  private zoneName(): void {
    const name = /^[A-Z]*/.exec(this.source.slice(this.at))?.[0] ?? '';
    if (!/^([A-Z]{3}|[A-Z]{3}T|WITA|[A-Z]{4}T)$/.test(name) || /^(GMT|UTC)./.test(name)) {
      throw new ParseFailure(`cannot parse ${quote(name)} with "%Z"`);
    }
    this.at += name.length;
    // An abbreviation has an offset only when the local zone uses it, in winter or in summer.
    const known = name === 'UTC' ? [] : [0, 182 * 86_400].map(LOCAL).filter((zone) => zone.name === name);
    this.location = fixedZone(name, this.hasZoneOffset ? this.location(0).offset : (known[0]?.offset ?? 0));
    this.hasZoneName = true;
  }

  /** Reads an offset such as `+09:00`. The number of colons in the directive says which parts are required. */
  private offset(colons: number): void {
    const failure = cannotParse(`${':'.repeat(colons)}z`);
    const first = this.source[this.at];
    if (first === 'Z') {
      this.at++;
      this.location = UTC;
      return;
    }
    if (first !== '+' && first !== '-') throw failure;
    this.at++;
    const part = (maximum: number): number | undefined => {
      const digits = /^\d\d/.exec(this.source.slice(this.at, this.at + 2))?.[0];
      if (digits === undefined || Number(digits) > maximum) return undefined;
      this.at += 2;
      return Number(digits);
    };
    const colon = (): boolean => {
      if (this.source[this.at] !== ':') return false;
      this.at++;
      return true;
    };
    const missingColon = new ParseFailure(`expected ':' for "%${':'.repeat(colons)}z"`);

    const hours = part(23);
    if (hours === undefined) throw failure;
    const hasColon = colon();
    if (!hasColon && (colons === 1 || colons === 2)) throw missingColon;
    const minutes = part(59);
    if (minutes === undefined && (colons === 1 || colons === 2)) throw failure;
    if (minutes === undefined && colons === 0 && hasColon) throw cannotParse('z');
    let seconds: number | undefined;
    if (minutes !== undefined && (colons > 1 || (colons === 0 && hasColon))) {
      const start = this.at;
      if (colon()) {
        seconds = part(59);
        if (seconds === undefined) {
          if (colons === 2) throw failure;
          this.at = start;
        }
      } else if (colons === 2) {
        throw missingColon;
      }
    }
    const offset = (hours * 60 + (minutes ?? 0)) * 60 + (seconds ?? 0);
    const name = this.hasZoneName ? this.location(0).name : '';
    this.location = fixedZone(name, first === '-' ? -offset : offset);
    this.hasZoneOffset = true;
  }
}
