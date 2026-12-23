/** String functions whose results must agree with the Go standard library, because users see them. */

const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;

const SHORT_ESCAPES = new Map([
  ['\x07', '\\a'],
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
  ['\v', '\\v'],
  ['\\', '\\\\'],
]);

const hex = (value: number, digits: number): string => value.toString(16).padStart(digits, '0');

function escapeCharacter(char: string, quoteMark: string): string {
  if (char === quoteMark) return `\\${char}`;
  const short = SHORT_ESCAPES.get(char);
  if (short !== undefined) return short;
  if (PRINTABLE.test(char)) return char;
  const code = char.codePointAt(0) as number;
  if (code < 0x80) return `\\x${hex(code, 2)}`;
  return code < 0x10000 ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`;
}

/** Quotes a string like `%q` or `strconv.Quote`. */
export function quote(text: string): string {
  let quoted = '';
  for (const char of text) quoted += escapeCharacter(char, '"');
  return `"${quoted}"`;
}

/** Quotes one character like `strconv.QuoteRune`. */
export const quoteCharacter = (char: string): string => `'${escapeCharacter(char, "'")}'`;

const SPACE = '[\\t-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+';
const LEADING_SPACE = new RegExp(`^${SPACE}`);
const SPACE_CHARACTER = new RegExp(`^${SPACE}$`);

export const trimStart = (text: string): string => text.replace(LEADING_SPACE, '');

export function trimEnd(text: string): string {
  // Not a regular expression: `\s+$` is quadratic on long runs of spaces.
  let end = text.length;
  while (end > 0 && SPACE_CHARACTER.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** `strings.Split`: an empty separator splits into characters. */
export const split = (text: string, separator: string): string[] =>
  separator === '' ? Array.from(text) : text.split(separator);

/**
 * Decodes UTF-8 the way Go reads a string: every invalid byte becomes its own U+FFFD.
 * (The standard decoders merge the bytes of a truncated sequence.)
 */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    let text = '';
    for (let i = 0; i < bytes.length; ) {
      const length = sequenceLength(bytes, i);
      text +=
        length === 0
          ? '\ufffd'
          : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(i, i + length));
      i += length || 1;
    }
    return text;
  }
}

/** Length of the valid UTF-8 sequence at `start`, or 0. */
function sequenceLength(bytes: Uint8Array, start: number): number {
  const first = bytes[start] as number;
  if (first < 0x80) return 1;
  const length =
    first >= 0xc2 && first <= 0xdf ? 2 : (first & 0xf0) === 0xe0 ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
  if (length === 0) return 0;
  const second = bytes[start + 1] ?? 0;
  const low = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const high = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (second < low || second > high) return 0;
  for (let i = 2; i < length; i++) {
    if (((bytes[start + i] ?? 0) & 0xc0) !== 0x80) return 0;
  }
  return length;
}
