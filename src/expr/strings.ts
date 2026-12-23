/** String functions of Go's standard library, for the built-in functions. */

import { ldexp } from '../jq/math.ts';
import { countCodePoints } from '../jq/paths.ts';

/** Upper case letters that replace one lower case letter where JavaScript would write two. */
function simpleUpper(code: number): number {
  // Greek vowels with an iota below have a capital of their own.
  const isGreek =
    (code >= 0x1f80 && code <= 0x1faf && (code & 0x8) === 0) || [0x1fb3, 0x1fc3, 0x1ff3].includes(code);
  if (!isGreek) return code;
  return code < 0x1fb0 ? code + 8 : code + 9;
}

const ASCII = /^[\0-\x7f]*$/;

/** `strings.ToUpper`: letter by letter, so that `ß` stays as it is. */
export function toUpper(text: string): string {
  if (ASCII.test(text)) return text.toUpperCase();
  let result = '';
  for (const char of text) {
    const upper = char.toUpperCase();
    result +=
      countCodePoints(upper) === 1 ? upper : String.fromCodePoint(simpleUpper(char.codePointAt(0) as number));
  }
  return result;
}

/** `strings.ToLower`: letter by letter, so that a `Σ` at the end of a word becomes `σ`. */
export function toLower(text: string): string {
  if (ASCII.test(text)) return text.toLowerCase();
  let result = '';
  for (const char of text) result += char === 'İ' ? 'i' : char.toLowerCase();
  return result;
}

/** `strings.Trim`: removes the characters of `cutset` from both ends. */
export function trimCharacters(text: string, cutset: string): string {
  const cut = new Set(cutset);
  const characters = Array.from(text);
  let start = 0;
  let end = characters.length;
  while (start < end && cut.has(characters[start] as string)) start++;
  while (end > start && cut.has(characters[end - 1] as string)) end--;
  return characters.slice(start, end).join('');
}

/** `strings.SplitN`, or `strings.SplitAfterN` when `keepsSeparator`. A negative `limit` means no limit. */
export function splitText(text: string, separator: string, limit: number, keepsSeparator: boolean): string[] {
  const max = limit < 0 ? Number.POSITIVE_INFINITY : limit;
  if (max === 0) return [];
  if (separator === '') {
    const characters = Array.from(text);
    if (characters.length <= max) return characters;
    return [...characters.slice(0, max - 1), characters.slice(max - 1).join('')];
  }
  const parts: string[] = [];
  let start = 0;
  while (parts.length < max - 1) {
    const end = text.indexOf(separator, start);
    if (end < 0) break;
    parts.push(text.slice(start, keepsSeparator ? end + separator.length : end));
    start = end + separator.length;
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * The parts of a text around what `strings.Replace` replaces; joining them with the new text gives the result.
 * A negative `limit` means no limit.
 */
export function splitForReplace(text: string, old: string, limit: number): string[] {
  if (limit === 0) return [text];
  if (old !== '') return splitText(text, old, limit < 0 ? limit : limit + 1, false);
  // An empty text is found before every character and at the end.
  const parts = ['', ...splitText(text, '', limit, false)];
  if (limit < 0 || limit > countCodePoints(text)) parts.push('');
  return parts;
}

const HEX_FLOAT = /^([+-]?)0[xX]([\da-fA-F]*)\.?([\da-fA-F]*)[pP]([+-]?\d+)$/;

/** `strconv.ParseFloat`. Returns `undefined` for texts that are no number or out of range. */
export function parseFloat64(spelling: string): number | undefined {
  // Underscores may separate digits. Any that is left makes the number invalid.
  const isHex = /^[+-]?0x/i.test(spelling);
  const text = spelling.replace(isHex ? /(?<=[\da-fx])_(?=[\da-f])/gi : /(?<=\d)_(?=\d)/g, '');
  const special = /^([+-]?)(?:(inf|infinity)|nan)$/i.exec(text);
  if (special !== null) {
    if (special[2] === undefined) return special[1] === '' ? Number.NaN : undefined;
    return special[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  let value: number;
  const [, sign, whole = '', fraction = '', exponent] = HEX_FLOAT.exec(text) ?? [];
  if (exponent !== undefined && whole + fraction !== '') {
    value = ldexp(Number(`0x${whole}${fraction}`), Number(exponent) - 4 * fraction.length);
    if (sign === '-') value = -value;
  } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    value = Number(text);
  } else {
    return undefined;
  }
  return Number.isFinite(value) ? value : undefined;
}

const BASE64_CHARACTER = /^[A-Za-z0-9+/]$/;

/** `base64.StdEncoding.DecodeString`: strict about padding, but line breaks are ignored. */
export function decodeBase64(text: string): Uint8Array {
  const bytes = Buffer.from(text);
  const fail = (offset: number): never => {
    throw new Error(`illegal base64 data at input byte ${offset}`);
  };
  let quantum = 0;
  const at = (i: number): string => String.fromCharCode(bytes[i] as number);
  const isBreak = (i: number): boolean => i < bytes.length && /[\r\n]/.test(at(i));
  for (let i = 0; i < bytes.length; i++) {
    if (isBreak(i)) continue;
    const c = at(i);
    if (BASE64_CHARACTER.test(c)) {
      quantum = (quantum + 1) % 4;
      continue;
    }
    if (c !== '=' || quantum < 2) fail(i);
    let next = i + 1;
    if (quantum === 2) {
      while (isBreak(next)) next++;
      if (next === bytes.length) fail(bytes.length);
      if (at(next) !== '=') fail(next - 1);
      next++;
    }
    while (isBreak(next)) next++;
    if (next < bytes.length) fail(next);
    quantum = 0;
    break;
  }
  if (quantum !== 0) fail(bytes.length - quantum);
  return Buffer.from(text.replace(/[\r\n]/g, ''), 'base64');
}
