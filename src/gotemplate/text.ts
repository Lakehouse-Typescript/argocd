/**
 * Go strings on top of JavaScript strings.
 *
 * A Go string is a byte sequence; a JavaScript string is a UTF-16 sequence. Text is kept as an ordinary
 * JavaScript string, and a byte that is not part of valid UTF-8 (after `trunc` cut a character in half, or
 * `b64dec` of binary data) is kept as one lone surrogate U+DC80..U+DCFF, which no well-formed text contains.
 * Converting back to bytes therefore gives exactly the bytes Go would have.
 */

const RAW_BYTE = /[\uDC80-\uDCFF]/u;
const LONE_SURROGATE = /\p{Cs}/u;
const LONE_SURROGATES = /\p{Cs}/gu;
const NON_ASCII = /[^\x00-\x7F]/;

/** The rune Go uses for text that is not valid UTF-8. */
export const RUNE_ERROR = 0xfffd;

/** True when every character of `text` is ASCII, so characters and bytes are the same thing. */
export function isAscii(text: string): boolean {
  return !NON_ASCII.test(text);
}

/** Replaces lone surrogates of caller-supplied text by U+FFFD, as a JSON decoder in Go does. */
export function fromCaller(text: string): string {
  return LONE_SURROGATE.test(text) ? text.replace(LONE_SURROGATES, '\uFFFD') : text;
}

/** Prepares engine text for the caller: joins split characters and replaces the invalid rest by U+FFFD. */
export function toCaller(text: string): string {
  return fromCaller(canonical(text));
}

/** The bytes of a Go string. */
export function toBytes(text: string): Uint8Array {
  if (!RAW_BYTE.test(text)) return Buffer.from(text, 'utf8');
  const parts: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      i++;
    } else if (unit >= 0xdc80 && unit <= 0xdcff) {
      if (i > start) parts.push(Buffer.from(text.slice(start, i), 'utf8'));
      parts.push(Uint8Array.of(unit - 0xdc00));
      start = i + 1;
    }
  }
  if (start < text.length) parts.push(Buffer.from(text.slice(start), 'utf8'));
  return Buffer.concat(parts);
}

/** The length of the UTF-8 sequence that starts at `at`, or 0 when the byte there is not valid. */
function sequenceLength(bytes: Uint8Array, at: number): number {
  const first = bytes[at]!;
  if (first < 0x80) return 1;
  let size: number;
  let low = 0x80;
  let high = 0xbf;
  if (first >= 0xc2 && first <= 0xdf) {
    size = 2;
  } else if (first >= 0xe0 && first <= 0xef) {
    size = 3;
    if (first === 0xe0) low = 0xa0;
    if (first === 0xed) high = 0x9f;
  } else if (first >= 0xf0 && first <= 0xf4) {
    size = 4;
    if (first === 0xf0) low = 0x90;
    if (first === 0xf4) high = 0x8f;
  } else {
    return 0;
  }
  if (at + size > bytes.length) return 0;
  const second = bytes[at + 1]!;
  if (second < low || second > high) return 0;
  for (let i = 2; i < size; i++) {
    const next = bytes[at + i]!;
    if (next < 0x80 || next > 0xbf) return 0;
  }
  return size;
}

/** The Go string made of `bytes`. */
export function fromBytes(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fast = buffer.toString('utf8');
  if (!fast.includes('\uFFFD')) return fast;
  let out = '';
  let start = 0;
  for (let i = 0; i < bytes.length; ) {
    const size = sequenceLength(bytes, i);
    if (size > 0) {
      i += size;
      continue;
    }
    if (i > start) out += buffer.toString('utf8', start, i);
    out += String.fromCharCode(0xdc00 + bytes[i]!);
    start = ++i;
  }
  return start < bytes.length ? out + buffer.toString('utf8', start) : out;
}

/** The canonical form of text made by concatenation: raw bytes that form a character become that character. */
export function canonical(text: string): string {
  return RAW_BYTE.test(text) ? fromBytes(toBytes(text)) : text;
}

/** `len(s)`: the number of bytes. */
export function byteLength(text: string): number {
  if (isAscii(text)) return text.length;
  return RAW_BYTE.test(text) ? toBytes(text).length : Buffer.byteLength(text, 'utf8');
}

/** `s[start:end]` in bytes. The caller has checked the bounds. */
export function byteSlice(text: string, start: number, end?: number): string {
  if (isAscii(text)) return text.slice(start, end);
  return fromBytes(toBytes(text).subarray(start, end));
}

/** The runes of a Go string; each invalid byte gives one U+FFFD. */
export function toRunes(text: string): number[] {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    out.push(code >= 0xd800 && code <= 0xdfff ? RUNE_ERROR : code);
  }
  return out;
}

/** `string(runes)`. */
export function fromRunes(runes: readonly number[]): string {
  let out = '';
  for (const rune of runes) out += runeToString(rune);
  return out;
}

/** `string(rune)`: U+FFFD for anything that is not a Unicode scalar value. */
export function runeToString(rune: number): string {
  if (rune < 0 || rune > 0x10ffff || (rune >= 0xd800 && rune <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(rune);
}

/** The number of runes, as `utf8.RuneCountInString`. */
export function runeCount(text: string): number {
  if (isAscii(text)) return text.length;
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** Orders strings by their bytes, as Go does. */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  let i = 0;
  while (i < length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (i === length) return a.length < b.length ? -1 : 1;
  const x = a.charCodeAt(i);
  const y = b.charCodeAt(i);
  if (x < 0xd800 && y < 0xd800) return x < y ? -1 : 1;
  return Math.sign(Buffer.compare(toBytes(a), toBytes(b)));
}

const LETTER = /^\p{L}$/u;
const DIGIT = /^\p{Nd}$/u;
const NUMBER = /^\p{N}$/u;
const PUNCT = /^\p{P}$/u;
const UPPER = /^\p{Lu}$/u;
const LOWER = /^\p{Ll}$/u;
const TITLE = /^\p{Lt}$/u;
const PRINT = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
const SPACE = /^[\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]$/;

/** `unicode.IsLetter`. */
export function isLetter(rune: number): boolean {
  if (rune < 0x80) return (rune >= 65 && rune <= 90) || (rune >= 97 && rune <= 122);
  return LETTER.test(String.fromCodePoint(rune));
}

/** `unicode.IsDigit`. */
export function isDigit(rune: number): boolean {
  if (rune < 0x80) return rune >= 48 && rune <= 57;
  return DIGIT.test(String.fromCodePoint(rune));
}

/** `unicode.IsNumber`. */
export function isNumber(rune: number): boolean {
  if (rune < 0x80) return rune >= 48 && rune <= 57;
  return NUMBER.test(String.fromCodePoint(rune));
}

/** `unicode.IsPunct`. */
export function isPunct(rune: number): boolean {
  return PUNCT.test(String.fromCodePoint(rune));
}

/** `unicode.IsUpper`. */
export function isUpper(rune: number): boolean {
  if (rune < 0x80) return rune >= 65 && rune <= 90;
  return UPPER.test(String.fromCodePoint(rune));
}

/** `unicode.IsLower`. */
export function isLower(rune: number): boolean {
  if (rune < 0x80) return rune >= 97 && rune <= 122;
  return LOWER.test(String.fromCodePoint(rune));
}

/** `unicode.IsTitle`. */
export function isTitle(rune: number): boolean {
  return rune >= 0x80 && TITLE.test(String.fromCodePoint(rune));
}

/** `unicode.IsSpace`. */
export function isSpace(rune: number): boolean {
  if (rune < 0x80) return rune === 32 || (rune >= 9 && rune <= 13);
  return rune <= 0xffff && SPACE.test(String.fromCharCode(rune));
}

/** `unicode.IsPrint`: letters, marks, numbers, punctuation, symbols and the ASCII space. */
export function isPrint(rune: number): boolean {
  if (rune < 0x80) return rune >= 0x20 && rune < 0x7f;
  if (rune > 0x10ffff || (rune >= 0xd800 && rune <= 0xdfff)) return false;
  return PRINT.test(String.fromCodePoint(rune));
}

/** Greek letters with iota subscript: Go maps them one to one, JavaScript expands them to two letters. */
function greekTitle(rune: number): number | undefined {
  if (rune >= 0x1f80 && rune <= 0x1faf) return (rune & 8) === 0 ? rune + 8 : rune;
  if (rune === 0x1fb3 || rune === 0x1fc3 || rune === 0x1ff3) return rune + 9;
  return undefined;
}

function single(mapped: string, rune: number): number {
  const code = mapped.codePointAt(0)!;
  return mapped.length === (code > 0xffff ? 2 : 1) ? code : rune;
}

/** `unicode.ToUpper`. */
export function toUpperRune(rune: number): number {
  if (rune < 0x80) return rune >= 97 && rune <= 122 ? rune - 32 : rune;
  return greekTitle(rune) ?? single(String.fromCodePoint(rune).toUpperCase(), rune);
}

/** `unicode.ToLower`. */
export function toLowerRune(rune: number): number {
  if (rune < 0x80) return rune >= 65 && rune <= 90 ? rune + 32 : rune;
  if (rune === 0x130) return 0x69;
  return single(String.fromCodePoint(rune).toLowerCase(), rune);
}

/** `unicode.ToTitle`. */
export function toTitleRune(rune: number): number {
  if (rune >= 0x1c4 && rune <= 0x1cc) return 0x1c5 + Math.floor((rune - 0x1c4) / 3) * 3;
  if (rune >= 0x1f1 && rune <= 0x1f3) return 0x1f2;
  if (rune >= 0x10d0 && rune <= 0x10ff) return rune;
  return toUpperRune(rune);
}

/** `strings.ToUpper`. */
export function toUpper(text: string): string {
  return isAscii(text) ? text.toUpperCase() : fromRunes(toRunes(text).map(toUpperRune));
}

/** `strings.ToLower`. */
export function toLower(text: string): string {
  return isAscii(text) ? text.toLowerCase() : fromRunes(toRunes(text).map(toLowerRune));
}

/** `strings.TrimSpace`. */
export function trimSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text.charCodeAt(start))) start++;
  while (end > start && isSpace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/** `strings.Trim(text, cutset)`. */
export function trimSet(text: string, cutset: string): string {
  const set = new Set(cutset);
  const chars = [...text];
  let start = 0;
  let end = chars.length;
  while (start < end && set.has(chars[start]!)) start++;
  while (end > start && set.has(chars[end - 1]!)) end--;
  return start === 0 && end === chars.length ? text : chars.slice(start, end).join('');
}

/** `strings.Split`: an empty separator splits into characters. */
export function split(text: string, separator: string): string[] {
  return separator === '' ? [...text] : text.split(separator);
}

/** `strings.SplitN`. */
export function splitN(text: string, separator: string, limit: number): string[] {
  if (limit === 0) return [];
  const parts = split(text, separator);
  if (limit < 0 || parts.length <= limit) return parts;
  return [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(separator)];
}
