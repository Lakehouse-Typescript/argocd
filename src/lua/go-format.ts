/**
 * `string.format`. gopher-lua passes the format to Go's `fmt.Sprintf`, so this is a port of the parts of Go's `fmt`
 * and `strconv` packages that are reachable from Lua, including the texts for wrong verbs and missing arguments.
 */

import { chargeSteps, chargeString } from './limits.ts';
import { formatFloat, formatInteger, goExponent, isInteger, parseNumber, toInt } from './number.ts';
import {
  LuaFunction,
  LuaTable,
  LuaUserData,
  type LuaValue,
  toLuaString,
  utf8SequenceLength,
  valueToString,
} from './value.ts';

/** Go rejects larger widths and precisions. */
const MAX_SIZE = 1_000_000;
const REPLACEMENT = '\xef\xbf\xbd';

/** Formats Lua values with a Go format string. Both strings are byte strings. */
export function goSprintf(format: string, args: LuaValue[]): string {
  return new Printer().print(format, args);
}

/** Go's name for the type of a Lua value, as `%T` and error texts show it. */
function goTypeName(value: LuaValue): string {
  switch (typeof value) {
    case 'number':
      return 'lua.LNumber';
    case 'string':
      return 'lua.LString';
    case 'boolean':
      return 'lua.LBool';
    case 'undefined':
      return '*lua.LNilType';
    default:
      if (value instanceof LuaTable) {
        return '*lua.LTable';
      }
      if (value instanceof LuaFunction) {
        return '*lua.LFunction';
      }
      return value instanceof LuaUserData ? '*lua.LUserData' : '*lua.LState';
  }
}

function runeCount(bytes: string): number {
  let count = 0;
  for (let i = 0; i < bytes.length; i += Math.max(1, utf8SequenceLength(bytes, i))) {
    count++;
  }
  return count;
}

class Printer {
  private parts: string[] = [];
  private minus = false;
  private plus = false;
  private sharp = false;
  private space = false;
  private zero = false;
  /** `%#v`. */
  private sharpV = false;
  private width: number | undefined;
  private precision: number | undefined;

  private argIndex = 0;
  private reordered = false;
  private goodIndex = true;

  print(format: string, args: LuaValue[]): string {
    const end = format.length;
    for (let i = 0; i < end; ) {
      const percent = format.indexOf('%', i);
      if (percent < 0) {
        this.write(format.slice(i));
        break;
      }
      if (percent > i) {
        this.write(format.slice(i, percent));
      }
      i = this.verb(format, percent + 1, args);
    }
    if (!this.reordered && this.argIndex < args.length) {
      this.clearFlags();
      const extra = args.slice(this.argIndex).map((arg) => this.typedValue(arg));
      this.write(`%!(EXTRA ${extra.join(', ')})`);
    }
    return this.parts.join('');
  }

  private write(text: string): void {
    chargeString(text.length);
    this.parts.push(text);
  }

  private clearFlags(): void {
    this.minus = false;
    this.plus = false;
    this.sharp = false;
    this.space = false;
    this.zero = false;
    this.sharpV = false;
    this.width = undefined;
    this.precision = undefined;
  }

  /** Handles one verb; `start` is the position after the percent sign. Returns the position after the verb. */
  private verb(format: string, start: number, args: LuaValue[]): number {
    const end = format.length;
    let i = this.flags(format, start);
    this.goodIndex = true;
    let afterIndex: boolean;
    [i, afterIndex] = this.argumentIndex(format, i, args.length);
    if (format[i] === '*') {
      // The width argument would have to be a Go int, which a Lua value never is.
      i++;
      this.argIndex += this.argIndex < args.length ? 1 : 0;
      this.write('%!(BADWIDTH)');
      afterIndex = false;
    } else {
      [this.width, i] = parseSize(format, i, end);
      if (afterIndex && this.width !== undefined) {
        this.goodIndex = false;
      }
    }
    if (i + 1 < end && format[i] === '.') {
      i++;
      if (afterIndex) {
        this.goodIndex = false;
      }
      [i, afterIndex] = this.argumentIndex(format, i, args.length);
      if (format[i] === '*') {
        i++;
        this.argIndex += this.argIndex < args.length ? 1 : 0;
        this.write('%!(BADPREC)');
        afterIndex = false;
      } else {
        const [precision, next] = parseSize(format, i, end);
        this.precision = precision ?? 0;
        i = next;
      }
    }
    if (!afterIndex) {
      [i] = this.argumentIndex(format, i, args.length);
    }
    if (i >= end) {
      this.write('%!(NOVERB)');
      return end;
    }
    const size = utf8SequenceLength(format, i);
    const verb = size === 0 ? REPLACEMENT : format.slice(i, i + size);
    i += Math.max(size, 1);
    if (verb === '%') {
      this.write('%');
    } else if (!this.goodIndex) {
      this.write(`%!${verb}(BADINDEX)`);
    } else if (this.argIndex >= args.length) {
      this.write(`%!${verb}(MISSING)`);
    } else {
      if (verb === 'v' || verb === 'w') {
        this.sharpV = this.sharp;
        this.sharp = false;
        this.plus = false;
      }
      this.write(this.format(args[this.argIndex], verb));
      this.argIndex++;
    }
    return i;
  }

  private flags(format: string, start: number): number {
    this.clearFlags();
    for (let i = start; ; i++) {
      switch (format[i]) {
        case '#':
          this.sharp = true;
          break;
        case '0':
          this.zero = true;
          break;
        case '+':
          this.plus = true;
          break;
        case '-':
          this.minus = true;
          break;
        case ' ':
          this.space = true;
          break;
        default:
          return i;
      }
    }
  }

  /** Handles an explicit argument index such as `[2]`. */
  private argumentIndex(format: string, i: number, count: number): [number, boolean] {
    if (format[i] !== '[') {
      return [i, false];
    }
    this.reordered = true;
    const close = format.length - i < 3 ? -1 : format.indexOf(']', i + 1);
    if (close < 0) {
      this.goodIndex = false;
      return [i + 1, false];
    }
    const [index, next] = parseSize(format, i + 1, close);
    const isNumber = index !== undefined && next === close;
    if (isNumber && index >= 1 && index <= count) {
      this.argIndex = index - 1;
      return [close + 1, true];
    }
    this.goodIndex = false;
    return [close + 1, isNumber];
  }

  private typedValue(value: LuaValue): string {
    return `${goTypeName(value)}=${this.format(value, 'v')}`;
  }

  private badVerb(verb: string, type: string, value: string): string {
    return `%!${verb}(${type}=${value})`;
  }

  private format(value: LuaValue, verb: string): string {
    if (verb === 'T') {
      return this.string(goTypeName(value), 's');
    }
    if (verb === 'p' && typeof value === 'object' && value !== undefined) {
      return this.pad(valueToString(value).replace(/^.*: /, ''));
    }
    if (verb === 'p' || verb === 'w') {
      return this.badVerb(verb, goTypeName(value), this.plainValue(value));
    }
    switch (typeof value) {
      case 'number':
        return this.number(value, verb);
      case 'string':
        if (verb === 'd' || verb === 'i') {
          return parseNumber(value) === undefined ? this.number(0, 'd') : this.string(value, 's');
        }
        return this.string(value, verb);
      case 'boolean':
        if (verb === 't') {
          return this.pad(String(value));
        }
        break;
      default:
        break;
    }
    if (/^[vsxXq]$/.test(verb)) {
      return this.string(valueToString(value), verb);
    }
    return value === undefined
      ? '&{}'
      : this.badVerb(verb, goTypeName(value), this.pad(valueToString(value)));
  }

  /** A value inside an error text, printed without the methods of its type. */
  private plainValue(value: LuaValue): string {
    if (typeof value === 'number') {
      return this.float(value, 'v');
    }
    return value === undefined ? '&{}' : this.string(valueToString(value), 's');
  }

  private number(value: number, verb: string): string {
    switch (verb) {
      case 'q':
      case 's':
        return this.string(isInteger(value) ? formatInteger(value) : formatFloat(value), verb);
      case 'b':
      case 'c':
      case 'd':
      case 'o':
      case 'x':
      case 'X':
      case 'U':
        return this.integer(toInt(value), verb);
      case 'i':
        return this.integer(toInt(value), 'd');
      case 'e':
      case 'E':
      case 'f':
      case 'F':
      case 'g':
      case 'G':
        return this.float(value, verb);
      default:
        return isInteger(value) ? this.integer(value, verb) : this.float(value, verb);
    }
  }

  private string(value: string, verb: string): string {
    switch (verb) {
      case 'v':
        return this.sharpV ? this.quoted(value) : this.pad(this.truncate(value));
      case 's':
        return this.pad(this.truncate(value));
      case 'x':
      case 'X':
        return this.hexString(value, verb);
      case 'q':
        return this.quoted(value);
      default:
        return this.badVerb(verb, 'string', this.pad(this.truncate(value)));
    }
  }

  private integer(value: number, verb: string): string {
    switch (verb) {
      case 'v':
      case 'd':
        return this.digits(value, 10, verb);
      case 'b':
        return this.digits(value, 2, verb);
      case 'o':
      case 'O':
        return this.digits(value, 8, verb);
      case 'x':
      case 'X':
        return this.digits(value, 16, verb);
      case 'c':
        return this.pad(encodeRune(value));
      case 'U':
        return this.unicode(value);
      default:
        return this.badVerb(verb, 'int64', this.digits(value, 10, 'v'));
    }
  }

  private float(value: number, verb: string): string {
    switch (verb) {
      case 'v':
        return this.floatText(value, 'g', undefined);
      case 'g':
      case 'G':
        return this.floatText(value, verb, undefined);
      case 'e':
      case 'E':
      case 'f':
        return this.floatText(value, verb, 6);
      case 'F':
        return this.floatText(value, 'f', 6);
      default:
        return this.badVerb(verb, 'float64', this.floatText(value, 'g', undefined));
    }
  }

  // --- layout ---------------------------------------------------------------------------------------------------

  private pad(text: string, zero = this.zero): string {
    if (!this.width) {
      return text;
    }
    const missing = this.width - runeCount(text);
    if (missing <= 0) {
      return text;
    }
    chargeString(missing);
    if (this.minus) {
      return text + ' '.repeat(missing);
    }
    return (zero ? '0' : ' ').repeat(missing) + text;
  }

  private truncate(text: string): string {
    if (this.precision === undefined) {
      return text;
    }
    let at = 0;
    for (let n = 0; n < this.precision && at < text.length; n++) {
      at += Math.max(1, utf8SequenceLength(text, at));
    }
    return text.slice(0, at);
  }

  private digits(value: number, base: number, verb: string): string {
    const isNegative = value < 0;
    const magnitude = Math.abs(value);
    let text = Number.isSafeInteger(magnitude) ? magnitude.toString(base) : BigInt(magnitude).toString(base);
    let precision = 0;
    if (this.precision !== undefined) {
      precision = this.precision;
      if (precision === 0 && value === 0) {
        return ' '.repeat(this.width ?? 0);
      }
    } else if (this.zero && !this.minus && this.width !== undefined) {
      precision = this.width - (isNegative || this.plus || this.space ? 1 : 0);
    }
    if (precision > text.length) {
      chargeString(precision);
      text = text.padStart(precision, '0');
    }
    if (this.sharp) {
      if (base === 2) {
        text = `0b${text}`;
      } else if (base === 8 && !text.startsWith('0')) {
        text = `0${text}`;
      } else if (base === 16) {
        text = `0x${text}`;
      }
    }
    if (verb === 'O') {
      text = `0o${text}`;
    } else if (verb === 'X') {
      text = text.toUpperCase();
    }
    const sign = isNegative ? '-' : this.plus ? '+' : this.space ? ' ' : '';
    return this.pad(sign + text, false);
  }

  private unicode(value: number): string {
    const code = value < 0 ? BigInt.asUintN(64, BigInt(value)) : BigInt(value);
    const digits = Math.max(4, this.precision ?? 0);
    chargeString(digits);
    let text = `U+${code.toString(16).toUpperCase().padStart(digits, '0')}`;
    if (this.sharp && value >= 0 && value <= 0x10ffff && isPrintable(value)) {
      text += ` '${encodeRune(value)}'`;
    }
    return this.pad(text, false);
  }

  private hexString(text: string, verb: string): string {
    const length = Math.min(text.length, this.precision ?? text.length);
    chargeSteps(length);
    chargeString(length * 5);
    if (length === 0) {
      return this.pad('');
    }
    const prefix = this.sharp ? '0x' : '';
    const bytes: string[] = [];
    for (let i = 0; i < length; i++) {
      bytes.push(text.charCodeAt(i).toString(16).padStart(2, '0'));
    }
    const result = this.space ? bytes.map((byte) => prefix + byte).join(' ') : prefix + bytes.join('');
    return this.pad(verb === 'X' ? result.toUpperCase() : result);
  }

  private quoted(value: string): string {
    const text = this.truncate(value);
    chargeSteps(text.length);
    if (this.sharp && canBackquote(text)) {
      return this.pad(`\`${text}\``);
    }
    return this.pad(goQuote(text, this.plus));
  }

  private floatText(value: number, verb: string, defaultPrecision: number | undefined): string {
    const precision = this.precision ?? defaultPrecision;
    if (!Number.isFinite(value)) {
      const text = Number.isNaN(value) ? 'NaN' : 'Inf';
      const isNegative = value < 0;
      const sign = isNegative ? '-' : this.plus ? '+' : this.space ? ' ' : Number.isNaN(value) ? '' : '+';
      const shown = !isNegative && !this.plus && !this.space && text === 'Inf' ? '+' : sign;
      return this.pad(shown + text, false);
    }
    const isNegative = value < 0 || Object.is(value, -0);
    chargeString(precision ?? 0);
    let text = formatMagnitude(Math.abs(value), verb.toLowerCase(), precision);
    if (this.sharp) {
      text = withPoint(text, verb.toLowerCase() === 'g' ? (precision ?? 6) : 0);
    }
    if (verb !== verb.toLowerCase()) {
      text = text.toUpperCase();
    }
    const sign = isNegative ? '-' : this.plus ? '+' : this.space ? ' ' : '';
    if (sign !== '' && this.zero && !this.minus && (this.width ?? 0) > text.length + 1) {
      chargeString(this.width ?? 0);
      return sign + text.padStart((this.width ?? 0) - 1, '0');
    }
    return this.pad(sign + text);
  }
}

/** Parses a width or precision. An excessive number swallows the rest of the format, as in Go. */
function parseSize(text: string, start: number, end: number): [number | undefined, number] {
  let value = 0;
  let i = start;
  for (; i < end; i++) {
    const digit = text.charCodeAt(i) - 48;
    if (!(digit >= 0 && digit <= 9)) {
      break;
    }
    if (value > MAX_SIZE) {
      return [undefined, end];
    }
    value = value * 10 + digit;
  }
  return [i === start ? undefined : value, i];
}

/** Restores the decimal point and trailing zeros for the `#` flag. */
function withPoint(text: string, significant: number): string {
  const split = text.indexOf('e');
  let mantissa = split < 0 ? text : text.slice(0, split);
  const tail = split < 0 ? '' : text.slice(split);
  let digits = significant - mantissa.replace('.', '').replace(/^0+/, '').length;
  if (!mantissa.includes('.')) {
    if (mantissa === '0') {
      digits--;
    }
    mantissa += '.';
  }
  return mantissa + '0'.repeat(Math.max(0, digits)) + tail;
}

/** Decimal digits without leading and trailing zeros, and the position of the decimal point before the first digit. */
interface Decimal {
  digits: string;
  point: number;
}

const DOUBLE = new DataView(new ArrayBuffer(8));

/** The exact decimal expansion of a double. */
function exactDecimal(value: number): Decimal {
  if (value === 0) {
    return { digits: '', point: 0 };
  }
  DOUBLE.setFloat64(0, value);
  const bits = DOUBLE.getBigUint64(0);
  const biased = Number(bits >> 52n) & 0x7ff;
  const fraction = bits & 0xfffffffffffffn;
  const mantissa = biased === 0 ? fraction : fraction | 0x10000000000000n;
  const exponent = Math.max(biased, 1) - 1075;
  const text = (exponent >= 0 ? mantissa << BigInt(exponent) : mantissa * 5n ** BigInt(-exponent)).toString();
  return { digits: text.replace(/0+$/, ''), point: text.length + Math.min(exponent, 0) };
}

/** Rounds to `count` digits, halves to even. */
function roundDecimal({ digits, point }: Decimal, count: number): Decimal {
  if (count >= digits.length) {
    return { digits, point };
  }
  if (count < 0) {
    return { digits: '', point: 0 };
  }
  const next = digits.charCodeAt(count) - 48;
  const isHalf = next === 5 && count === digits.length - 1;
  const isOdd = count > 0 && (digits.charCodeAt(count - 1) & 1) === 1;
  const kept = digits.slice(0, count);
  if (next < 5 || (isHalf && !isOdd)) {
    return { digits: kept.replace(/0+$/, ''), point: kept === '' ? 0 : point };
  }
  let i = count - 1;
  while (i >= 0 && kept.charCodeAt(i) === 57) {
    i--;
  }
  if (i < 0) {
    return { digits: '1', point: point + 1 };
  }
  return { digits: kept.slice(0, i) + String.fromCharCode(kept.charCodeAt(i) + 1), point };
}

/** `strconv.FormatFloat` for a non-negative finite value and the verbs e, f and g. */
function formatMagnitude(value: number, verb: string, precision: number | undefined): string {
  if (precision === undefined) {
    return formatFloat(value);
  }
  const exact = exactDecimal(value);
  if (verb === 'f') {
    return fixed(roundDecimal(exact, exact.point + precision), precision);
  }
  if (verb === 'e') {
    return scientific(roundDecimal(exact, precision + 1), precision);
  }
  const significant = Math.max(precision, 1);
  const rounded = roundDecimal(exact, significant);
  const count = rounded.digits.length;
  const threshold = significant > count && count >= rounded.point ? count : significant;
  const exponent = rounded.point - 1;
  if (count > 0 && (exponent < -4 || exponent >= threshold)) {
    return scientific(rounded, Math.min(significant, count) - 1);
  }
  return fixed(rounded, Math.max(count - rounded.point, 0));
}

function fixed({ digits, point }: Decimal, precision: number): string {
  const whole = point > 0 ? digits.slice(0, point).padEnd(point, '0') : '0';
  if (precision === 0) {
    return whole;
  }
  const fraction = point >= 0 ? digits.slice(point) : '0'.repeat(-point) + digits;
  return `${whole}.${fraction.slice(0, precision).padEnd(precision, '0')}`;
}

function scientific({ digits, point }: Decimal, precision: number): string {
  const first = digits === '' ? '0' : digits.charAt(0);
  const rest = precision > 0 ? `.${digits.slice(1).padEnd(precision, '0')}` : '';
  return first + rest + goExponent(digits === '' ? 0 : point - 1);
}

function encodeRune(code: number): string {
  if (!(code >= 0 && code <= 0x10ffff) || (code >= 0xd800 && code < 0xe000)) {
    return REPLACEMENT;
  }
  return toLuaString(String.fromCodePoint(code));
}

const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;

/** Go's `strconv.IsPrint`. */
function isPrintable(code: number): boolean {
  if (code < 0x7f) {
    return code >= 0x20;
  }
  return !(code >= 0xd800 && code < 0xe000) && PRINTABLE.test(String.fromCodePoint(code));
}

function canBackquote(text: string): boolean {
  if (/[\x00-\x08\x0a-\x1f`\x7f]/.test(text) || text.includes('\xef\xbb\xbf')) {
    return false;
  }
  for (let i = 0; i < text.length; ) {
    const size = utf8SequenceLength(text, i);
    if (size === 0) {
      return false;
    }
    i += size;
  }
  return true;
}

const QUOTE_ESCAPES: Record<string, string> = {
  '\x07': '\\a',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\v': '\\v',
  '"': '\\"',
  '\\': '\\\\',
};

/** Go's `strconv.Quote`, or `QuoteToASCII`, for a byte string. */
function goQuote(text: string, asciiOnly: boolean): string {
  let result = '"';
  for (let i = 0; i < text.length; ) {
    const size = utf8SequenceLength(text, i);
    const char = text.slice(i, i + Math.max(size, 1));
    i += Math.max(size, 1);
    if (size <= 1) {
      const code = char.charCodeAt(0);
      if (size === 1 && code >= 0x20 && code < 0x7f && char !== '"' && char !== '\\') {
        result += char;
      } else {
        result +=
          (size === 1 ? QUOTE_ESCAPES[char] : undefined) ?? `\\x${code.toString(16).padStart(2, '0')}`;
      }
      continue;
    }
    const code = Buffer.from(char, 'latin1').toString('utf8').codePointAt(0)!;
    if (!asciiOnly && isPrintable(code)) {
      result += char;
    } else {
      const hex = code.toString(16);
      result += code < 0x10000 ? `\\u${hex.padStart(4, '0')}` : `\\U${hex.padStart(8, '0')}`;
    }
  }
  return `${result}"`;
}
