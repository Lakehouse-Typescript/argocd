/** Go's `strconv`: quoting, and conversion between numbers and text. */

import { canonical, isPrint, runeToString } from './text.ts';

/** The largest Go `uint64`. */
export const MAX_UINT64 = (1n << 64n) - 1n;
/** The largest Go `int64`. */
export const MAX_INT64 = (1n << 63n) - 1n;

function hex(value: number, width: number): string {
  return value.toString(16).padStart(width, '0');
}

function isRawByte(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

const SIMPLE_ESCAPES: ReadonlyMap<number, string> = new Map([
  [7, '\\a'],
  [8, '\\b'],
  [12, '\\f'],
  [10, '\\n'],
  [13, '\\r'],
  [9, '\\t'],
  [11, '\\v'],
]);

function escapeRune(rune: number, quote: string, asciiOnly: boolean): string {
  const char = String.fromCodePoint(rune);
  if (char === quote || char === '\\') return `\\${char}`;
  if ((!asciiOnly || rune < 0x80) && isPrint(rune)) return char;
  const simple = SIMPLE_ESCAPES.get(rune);
  if (simple !== undefined) return simple;
  if (rune < 0x20 || rune === 0x7f) return `\\x${hex(rune, 2)}`;
  return rune < 0x10000 ? `\\u${hex(rune, 4)}` : `\\U${hex(rune, 8)}`;
}

/** `strconv.Quote`, or `strconv.QuoteToASCII` with `asciiOnly`. */
export function quote(text: string, asciiOnly = false): string {
  if (/^[ !#-[\]-~]*$/.test(text)) return `"${text}"`;
  let out = '"';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    out += isRawByte(code) ? `\\x${hex(code - 0xdc00, 2)}` : escapeRune(code, '"', asciiOnly);
  }
  return `${out}"`;
}

/** `strconv.QuoteRune`, or `strconv.QuoteRuneToASCII` with `asciiOnly`. */
export function quoteRune(rune: number, asciiOnly = false): string {
  const valid = runeToString(rune).codePointAt(0)!;
  return `'${escapeRune(valid, "'", asciiOnly)}'`;
}

/** `strconv.CanBackquote`. */
export function canBackquote(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code === 0xfeff || isRawByte(code)) return false;
    if ((code < 0x20 && code !== 9) || char === '`' || code === 0x7f) return false;
  }
  return true;
}

const ESCAPED: ReadonlyMap<string, number> = new Map([
  ['a', 7],
  ['b', 8],
  ['f', 12],
  ['n', 10],
  ['r', 13],
  ['t', 9],
  ['v', 11],
  ['\\', 92],
]);

/** `strconv.UnquoteChar`: the decoded character, and where the rest starts; `undefined` for a syntax error. */
export function unquoteChar(
  text: string,
  at: number,
  quoteChar: string,
): { rune: number; isByte: boolean; next: number } | undefined {
  const code = text.codePointAt(at);
  if (code === undefined) return undefined;
  const char = String.fromCodePoint(code);
  if (char === quoteChar && (quoteChar === "'" || quoteChar === '"')) return undefined;
  if (char !== '\\') {
    return isRawByte(code)
      ? { rune: code - 0xdc00, isByte: true, next: at + 1 }
      : { rune: code, isByte: false, next: at + char.length };
  }
  const kind = text[at + 1];
  if (kind === undefined) return undefined;
  const simple = ESCAPED.get(kind);
  if (simple !== undefined) return { rune: simple, isByte: false, next: at + 2 };
  if (kind === "'" || kind === '"') {
    return kind === quoteChar ? { rune: kind.charCodeAt(0), isByte: false, next: at + 2 } : undefined;
  }
  if (kind === 'x' || kind === 'u' || kind === 'U') {
    const width = kind === 'x' ? 2 : kind === 'u' ? 4 : 8;
    const digits = text.slice(at + 2, at + 2 + width);
    if (digits.length !== width || !/^[0-9a-fA-F]+$/.test(digits)) return undefined;
    const value = Number.parseInt(digits, 16);
    if (kind === 'x') return { rune: value, isByte: true, next: at + 4 };
    if (value > 0x10ffff || isRawByte(value)) return undefined;
    return { rune: value, isByte: false, next: at + 2 + width };
  }
  const octal = text.slice(at + 1, at + 4);
  if (!/^[0-7]{3}$/.test(octal)) return undefined;
  const value = Number.parseInt(octal, 8);
  return value > 255 ? undefined : { rune: value, isByte: true, next: at + 4 };
}

/** `strconv.Unquote` for a double-quoted or raw string; `undefined` for a syntax error. */
export function unquote(text: string): string | undefined {
  const quoteChar = text[0];
  if (text.length < 2 || text.at(-1) !== quoteChar) return undefined;
  const body = text.slice(1, -1);
  if (quoteChar === '`') return body.replaceAll('\r', '');
  if (quoteChar !== '"' || body.includes('\n')) return undefined;
  if (!body.includes('\\')) return body.includes('"') ? undefined : body;
  let out = '';
  for (let i = 0; i < body.length; ) {
    const char = unquoteChar(body, i, '"');
    if (char === undefined) return undefined;
    if (char.isByte && char.rune >= 0x80) out += String.fromCharCode(0xdc00 + char.rune);
    else out += String.fromCodePoint(char.rune);
    i = char.next;
  }
  return canonical(out);
}

function underscoresOk(text: string): boolean {
  let body = text.replace(/^[+-]/, '');
  let isHex = false;
  let previous = '^';
  if (/^0[box]/i.test(body)) {
    isHex = /^0x/i.test(body);
    previous = '0';
    body = body.slice(2);
  }
  for (const char of body) {
    if ((char >= '0' && char <= '9') || (isHex && /[a-f]/i.test(char))) {
      previous = '0';
    } else if (char === '_') {
      if (previous !== '0') return false;
      previous = '_';
    } else {
      if (previous === '_') return false;
      previous = '!';
    }
  }
  return previous !== '_';
}

/** What `strconv` returns: a value, and the reason when it is not exact. */
export interface ParsedNumber<T> {
  readonly value: T;
  readonly error?: 'syntax' | 'range';
}

/** The text of Go's `*strconv.NumError`. */
export function numberError(fn: string, text: string, error: 'syntax' | 'range'): string {
  return `strconv.${fn}: parsing ${quote(text)}: ${error === 'range' ? 'value out of range' : 'invalid syntax'}`;
}

function digitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 0x20;
  return lower >= 97 && lower <= 122 ? lower - 87 : 99;
}

/** `strconv.ParseUint(text, base, 64)`. */
export function parseUint(text: string, base: number): ParsedNumber<bigint> {
  let radix = base;
  let start = 0;
  if (text === '') return { value: 0n, error: 'syntax' };
  if (base === 0) {
    radix = 10;
    if (text[0] === '0') {
      const kind = text.length >= 3 ? text[1]!.toLowerCase() : '';
      radix = kind === 'b' ? 2 : kind === 'x' ? 16 : 8;
      start = kind === 'b' || kind === 'x' || kind === 'o' ? 2 : 1;
    }
  }
  const factor = BigInt(radix);
  let value = 0n;
  let underscores = false;
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 95 && base === 0) {
      underscores = true;
      continue;
    }
    const digit = digitValue(code);
    if (digit >= radix) return { value: 0n, error: 'syntax' };
    value = value * factor + BigInt(digit);
    if (value > MAX_UINT64) return { value: MAX_UINT64, error: 'range' };
  }
  return underscores && !underscoresOk(text) ? { value: 0n, error: 'syntax' } : { value };
}

/** `strconv.ParseInt(text, base, 64)`. */
export function parseInt64(text: string, base: number): ParsedNumber<bigint> {
  const negative = text[0] === '-';
  const parsed = parseUint(negative || text[0] === '+' ? text.slice(1) : text, base);
  if (parsed.error === 'syntax') return parsed;
  if (!negative && parsed.value > MAX_INT64) return { value: MAX_INT64, error: 'range' };
  if (negative && parsed.value > MAX_INT64 + 1n) return { value: -MAX_INT64 - 1n, error: 'range' };
  return { value: negative ? -parsed.value : parsed.value };
}

const DECIMAL_FLOAT = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;
const HEX_FLOAT = /^([+-]?)0x([0-9a-f]*)(?:\.([0-9a-f]*))?p([+-]?[0-9]+)$/i;

/** `strconv.ParseFloat(text, 64)`. */
export function parseFloat64(text: string): ParsedNumber<number> {
  if (/^[+-]?inf(?:inity)?$/i.test(text)) {
    return { value: text[0] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY };
  }
  if (/^nan$/i.test(text)) return { value: Number.NaN };
  if (text.includes('_') && !underscoresOk(text)) return { value: 0, error: 'syntax' };
  const plain = text.replaceAll('_', '');
  const hexadecimal = HEX_FLOAT.exec(plain);
  let value: number;
  if (hexadecimal !== null) {
    const fraction = hexadecimal[3] ?? '';
    const digits = hexadecimal[2]! + fraction;
    if (digits === '') return { value: 0, error: 'syntax' };
    const exponent = Number(hexadecimal[4]) - fraction.length * 4;
    value = scaleBinary(BigInt(`0x${digits}`), exponent);
    if (hexadecimal[1] === '-') value = -value;
  } else {
    if (!DECIMAL_FLOAT.test(plain)) return { value: 0, error: 'syntax' };
    value = Number(plain);
  }
  return Number.isFinite(value) ? { value } : { value, error: 'range' };
}

/** The float64 nearest to `mantissa * 2^exponent`, ties to even. */
function scaleBinary(mantissa: bigint, exponent: number): number {
  if (mantissa === 0n) return 0;
  const bits = mantissa.toString(2).length;
  if (bits + exponent > 1024) return Number.POSITIVE_INFINITY;
  if (bits + exponent < -1080) return 0;
  const drop = Math.max(bits - 53, -1074 - exponent);
  let kept = mantissa;
  let scale = exponent;
  if (drop > 0) {
    const shift = BigInt(drop);
    const rest = mantissa & ((1n << shift) - 1n);
    const half = 1n << (shift - 1n);
    kept = mantissa >> shift;
    if (rest > half || (rest === half && (kept & 1n) === 1n)) kept += 1n;
    scale += drop;
  }
  let value = Number(kept);
  for (; scale > 0; scale -= Math.min(scale, 1000)) value *= 2 ** Math.min(scale, 1000);
  for (; scale < 0; scale += Math.min(-scale, 1000)) value /= 2 ** Math.min(-scale, 1000);
  return value;
}

/** Significant decimal digits without trailing zeros; the value is `0.digits * 10^point`. */
interface Digits {
  digits: string;
  point: number;
}

function floatParts(value: number): { mantissa: bigint; exponent: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(value));
  const bits = view.getBigUint64(0);
  const biased = Number(bits >> 52n);
  const fraction = bits & ((1n << 52n) - 1n);
  return biased === 0
    ? { mantissa: fraction, exponent: -1074 }
    : { mantissa: fraction | (1n << 52n), exponent: biased - 1075 };
}

function trimDigits(digits: string, point: number): Digits {
  const trimmed = digits.replace(/0+$/, '');
  return trimmed === '' ? { digits: '', point: 0 } : { digits: trimmed, point };
}

function shortestDigits(value: number): Digits {
  if (value === 0) return { digits: '', point: 0 };
  const [mantissa, exponent] = Math.abs(value).toExponential().split('e') as [string, string];
  return trimDigits(mantissa.replace('.', ''), Number(exponent) + 1);
}

function exactDigits(value: number): Digits {
  if (value === 0) return { digits: '', point: 0 };
  const { mantissa, exponent } = floatParts(value);
  if (exponent >= 0) {
    const digits = (mantissa << BigInt(exponent)).toString();
    return trimDigits(digits, digits.length);
  }
  const digits = (mantissa * 5n ** BigInt(-exponent)).toString();
  return trimDigits(digits, digits.length + exponent);
}

function roundDigits(exact: Digits, count: number): Digits {
  const { digits, point } = exact;
  if (count < 0) return { digits: '', point: 0 };
  if (count >= digits.length) return exact;
  const next = digits[count]!;
  const isHalf = next === '5' && count + 1 === digits.length;
  const up = isHalf ? count > 0 && Number(digits[count - 1]) % 2 === 1 : next >= '5';
  if (!up) return trimDigits(digits.slice(0, count), point);
  let i = count - 1;
  while (i >= 0 && digits[i] === '9') i--;
  if (i < 0) return { digits: '1', point: point + 1 };
  return { digits: digits.slice(0, i) + String(Number(digits[i]) + 1), point };
}

function scientific(d: Digits, precision: number, marker: string): string {
  const exponent = d.digits === '' ? 0 : d.point - 1;
  let out = d.digits === '' ? '0' : d.digits[0]!;
  if (precision > 0) out += `.${d.digits.slice(1, precision + 1).padEnd(precision, '0')}`;
  return `${out}${marker}${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
}

function positional(d: Digits, precision: number): string {
  const whole = d.point > 0 ? d.digits.slice(0, d.point).padEnd(d.point, '0') : '0';
  if (precision <= 0) return whole;
  const fraction =
    d.point >= 0 ? d.digits.slice(d.point) : '0'.repeat(Math.min(-d.point, precision)) + d.digits;
  return `${whole}.${fraction.slice(0, precision).padEnd(precision, '0')}`;
}

function hexFloat(value: number, precision: number, upper: boolean): string {
  let { mantissa, exponent } = floatParts(value);
  if (mantissa === 0n) {
    exponent = 0;
  } else {
    exponent += 52;
    while ((mantissa & (1n << 52n)) === 0n) {
      mantissa <<= 1n;
      exponent--;
    }
  }
  mantissa <<= 8n;
  const top = 1n << 60n;
  if (precision >= 0 && precision < 15) {
    const shift = BigInt(precision * 4);
    const extra = (mantissa << shift) & (top - 1n);
    mantissa >>= 60n - shift;
    if ((extra | (mantissa & 1n)) > 1n << 59n) mantissa++;
    mantissa <<= 60n - shift;
    if ((mantissa & (1n << 61n)) !== 0n) {
      mantissa >>= 1n;
      exponent++;
    }
  }
  const lead = (mantissa >> 60n) & 1n;
  let fraction = (mantissa & (top - 1n)).toString(16).padStart(15, '0');
  fraction =
    precision < 0 ? fraction.replace(/0+$/, '') : fraction.padEnd(precision, '0').slice(0, precision);
  const text = `0x${lead}${fraction === '' ? '' : `.${fraction}`}p${exponent < 0 ? '-' : '+'}${String(
    Math.abs(exponent),
  ).padStart(2, '0')}`;
  return upper ? text.toUpperCase() : text;
}

/** `strconv.FormatFloat(value, verb, precision, 64)`; precision -1 is the shortest text that reads back equal. */
export function formatFloat(value: number, verb: string, precision: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  const sign = value < 0 || Object.is(value, -0) ? '-' : '';
  if (verb === 'b') {
    const { mantissa, exponent } = floatParts(value);
    return `${sign}${mantissa}p${exponent >= 0 ? '+' : ''}${exponent}`;
  }
  if (verb === 'x' || verb === 'X') return sign + hexFloat(value, precision, verb === 'X');
  const shortest = precision < 0;
  let d: Digits;
  let places = precision;
  if (shortest) {
    d = shortestDigits(value);
    const count = d.digits.length;
    places = verb === 'e' || verb === 'E' ? count - 1 : verb === 'f' ? Math.max(count - d.point, 0) : count;
  } else {
    d = exactDigits(value);
    if (verb === 'e' || verb === 'E') {
      d = roundDigits(d, precision + 1);
    } else if (verb === 'f') {
      d = roundDigits(d, d.point + precision);
    } else {
      if (places === 0) places = 1;
      d = roundDigits(d, places);
    }
  }
  if (verb === 'e' || verb === 'E') return sign + scientific(d, places, verb);
  if (verb === 'f') return sign + positional(d, places);
  const count = d.digits.length;
  let limit = places;
  if (limit > count && count >= d.point) limit = count;
  if (shortest) limit = 6;
  const exponent = d.point - 1;
  if (exponent < -4 || exponent >= limit) {
    return sign + scientific(d, Math.min(places, count) - 1, verb === 'g' ? 'e' : 'E');
  }
  const total = places > d.point ? count : places;
  return sign + positional(d, Math.max(total - d.point, 0));
}
