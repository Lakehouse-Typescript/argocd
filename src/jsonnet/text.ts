/**
 * String helpers.
 *
 * Jsonnet strings are sequences of Unicode code points. They are kept as well-formed JavaScript strings, so
 * only strings with surrogate pairs need special care when it comes to lengths, indices and order.
 */
import { isUtf8 } from 'node:buffer';

const SURROGATE = /[\ud800-\udfff]/;

/**
 * Length and indexing by code point. Remembers the last long string, because Jsonnet code tends to walk over
 * one string character by character.
 */
export class CodePoints {
  private text = '';
  /** Where the characters of `text` start, or undefined when every character is a single UTF-16 unit. */
  private starts: Uint32Array | undefined;

  length(text: string): number {
    if (text.length < 16 && !SURROGATE.test(text)) return text.length;
    const starts = this.load(text);
    return starts === undefined ? text.length : starts.length - 1;
  }

  /** The character at an index that is known to be in range. */
  at(text: string, index: number): string {
    return this.slice(text, index, index + 1);
  }

  slice(text: string, from: number, to: number): string {
    if (text.length < 16 && !SURROGATE.test(text)) return text.slice(from, to);
    const starts = this.load(text);
    if (starts === undefined) return text.slice(from, to);
    const last = starts.length - 1;
    return text.slice(starts[Math.min(from, last)], starts[Math.min(to, last)]);
  }

  private load(text: string): Uint32Array | undefined {
    if (text !== this.text) {
      this.text = text;
      this.starts = SURROGATE.test(text) ? findStarts(text) : undefined;
    }
    return this.starts;
  }
}

/** The offset of every character in a well-formed string, followed by its length. */
function findStarts(text: string): Uint32Array {
  const starts = new Uint32Array(text.length + 1);
  let count = 0;
  for (let at = 0; at < text.length; at++) {
    starts[count++] = at;
    const unit = text.charCodeAt(at);
    if (unit >= 0xd800 && unit < 0xdc00) at++;
  }
  starts[count++] = text.length;
  return starts.slice(0, count);
}

/** Orders by code point: negative, zero or positive. JavaScript's `<` orders by UTF-16 unit. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      // Move the surrogates, which stand for the code points above 0xffff, behind the rest of the range.
      x = x < 0xe000 ? x + 0x2000 : x - 0x800;
      y = y < 0xe000 ? y + 0x2000 : y - 0x800;
    }
    return x - y;
  }
  return a.length - b.length;
}

const NEEDS_ESCAPE = /["\\\u0000-\u001f\u007f-\u009f]/;
const ESCAPES = /["\\\u0000-\u001f\u007f-\u009f]/g;
const SHORT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '\\"'],
  ['\\', '\\\\'],
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
]);

function hex(code: number, digits: number): string {
  return code.toString(16).padStart(digits, '0');
}

/** A JSON string literal as Jsonnet writes it: control characters including U+007F to U+009F are escaped. */
export function quoteJson(text: string): string {
  if (!NEEDS_ESCAPE.test(text)) return `"${text}"`;
  const escaped = text.replace(ESCAPES, (c) => SHORT_ESCAPES.get(c) ?? `\\u${hex(c.charCodeAt(0), 4)}`);
  return `"${escaped}"`;
}

/** A JSON string literal as Go's `encoding/json` writes it without HTML escaping. */
export function quoteGoJson(text: string): string {
  return JSON.stringify(text).replace(/[\u2028\u2029]/g, (c) => `\\u${hex(c.charCodeAt(0), 4)}`);
}

const GO_ESCAPES: ReadonlyMap<number, string> = new Map([
  [7, '\\a'],
  [8, '\\b'],
  [9, '\\t'],
  [10, '\\n'],
  [11, '\\v'],
  [12, '\\f'],
  [13, '\\r'],
  [92, '\\\\'],
]);

function quoteRune(character: string, quote: string, asciiOnly: boolean): string {
  if (character === quote) return `\\${quote}`;
  const code = character.codePointAt(0)!;
  const short = GO_ESCAPES.get(code);
  if (short !== undefined) return short;
  if (code < 0x7f ? code >= 0x20 : !asciiOnly && /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(character))
    return character;
  if (code < 0x20 || code === 0x7f) return `\\x${hex(code, 2)}`;
  return code < 0x10000 ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`;
}

/** Go's `strconv.Quote`, the `%q` verb for strings. */
export function goQuote(text: string): string {
  let result = '"';
  for (const character of text) result += quoteRune(character, '"', false);
  return `${result}"`;
}

/** Go's `strconv.QuoteRune`, or `QuoteRuneToASCII`. The empty string stands for the end of the input. */
export function goQuoteRune(character: string, asciiOnly = false): string {
  return character === '' ? "'\\ufffd'" : `'${quoteRune(character, "'", asciiOnly)}'`;
}

/** Decodes UTF-8 like Go: every byte that is not part of a valid sequence becomes one U+FFFD. */
export function decodeUtf8(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isUtf8(buffer)) return buffer.toString('utf8');
  const parts: string[] = [];
  let start = 0;
  let at = 0;
  while (at < buffer.length) {
    const length = sequenceLength(buffer, at);
    if (length > 0) {
      at += length;
      continue;
    }
    parts.push(buffer.toString('utf8', start, at), '\ufffd');
    at++;
    start = at;
  }
  parts.push(buffer.toString('utf8', start));
  return parts.join('');
}

/** Length of the valid UTF-8 sequence that starts at an offset, or 0. */
function sequenceLength(buffer: Buffer, at: number): number {
  const lead = buffer[at]!;
  if (lead < 0x80) return 1;
  const length =
    lead >= 0xc2 && lead < 0xe0 ? 2 : lead >= 0xe0 && lead < 0xf0 ? 3 : lead >= 0xf0 && lead < 0xf5 ? 4 : 0;
  return length > 0 && at + length <= buffer.length && isUtf8(buffer.subarray(at, at + length)) ? length : 0;
}

/** Replaces lone surrogates, which Jsonnet strings cannot contain, by U+FFFD. */
export function wellFormed(text: string): string {
  if (!SURROGATE.test(text)) return text;
  return text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
}

/** Go's `strings.EqualFold`: equality under simple Unicode case folding. */
export function equalsFold(a: string, b: string): boolean {
  if (a === b) return true;
  const x = Array.from(a);
  const y = Array.from(b);
  if (x.length !== y.length) return false;
  return x.every((character, i) => character === y[i] || equalsFoldCharacter(character, y[i]!));
}

function equalsFoldCharacter(a: string, b: string): boolean {
  if (a <= '\x7f' && b <= '\x7f') return a.toLowerCase() === b.toLowerCase();
  // A case-insensitive Unicode pattern compares by simple case folding. The hexadecimal escape means the
  // pattern is always exactly one literal character.
  return new RegExp(`^\\u{${a.codePointAt(0)!.toString(16)}}$`, 'iu').test(b);
}

const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`);
const IS_SPACE = new RegExp(`[${SPACE}]`);

/** Go's `strings.TrimSpace`. */
export function trimSpace(text: string): string {
  let end = text.length;
  while (end > 0 && IS_SPACE.test(text[end - 1]!)) end--;
  return text.slice(0, end).replace(LEADING_SPACE, '');
}
