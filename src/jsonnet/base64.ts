/** Base64 with the checks and error messages of Go's `encoding/base64`. */

const REGULAR = /^[A-Za-z0-9+/]*={0,2}$/;

/** The decoded bytes, or the reason why the text is not valid. */
export function decodeBase64(text: string): Buffer | string {
  const length = Buffer.byteLength(text, 'utf8');
  if (length % 4 !== 0) {
    return `input string appears not to be a base64 encoded string. Wrong length found (${length})`;
  }
  if (REGULAR.test(text)) return Buffer.from(text, 'base64');
  const offset = findCorruptByte(Buffer.from(text, 'utf8'));
  if (offset !== undefined) return `failed to decode: illegal base64 data at input byte ${offset}`;
  return Buffer.from(text.replace(/[\r\n]/g, ''), 'base64');
}

const PADDING = 61;

function isAlphabet(byte: number): boolean {
  return (
    (byte >= 65 && byte <= 90) ||
    (byte >= 97 && byte <= 122) ||
    (byte >= 48 && byte <= 57) ||
    byte === 43 ||
    byte === 47
  );
}

/** The offset that Go reports for invalid input. Line breaks are allowed anywhere. */
function findCorruptByte(bytes: Buffer): number | undefined {
  const isNewline = (at: number): boolean => bytes[at] === 10 || bytes[at] === 13;
  /** Number of characters in the current group of four. */
  let filled = 0;
  for (let at = 0; at < bytes.length; at++) {
    const byte = bytes[at]!;
    if (isAlphabet(byte)) {
      filled = (filled + 1) % 4;
      continue;
    }
    if (isNewline(at)) continue;
    if (byte !== PADDING || filled < 2) return at;
    let next = at + 1;
    if (filled === 2) {
      while (isNewline(next)) next++;
      if (next === bytes.length) return next;
      if (bytes[next] !== PADDING) return next - 1;
      next++;
    }
    while (isNewline(next)) next++;
    return next < bytes.length ? next : undefined;
  }
  return filled === 0 ? undefined : bytes.length - filled;
}
