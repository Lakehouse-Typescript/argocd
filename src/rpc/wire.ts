/**
 * The protobuf wire format: varints, texts and byte strings.
 *
 * Bad input gives the errors of the code that gogo/protobuf generates, because servers send them to clients.
 */
import { ArgoError } from '../errors.ts';

/** How a field is written; the low three bits of its tag. */
export const VARINT = 0;
/** A length followed by that many bytes. */
export const DELIMITED = 2;

const TWO_32 = 2 ** 32;

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
const unexpectedEnd = (): ArgoError => invalid('unexpected EOF');

/** Reads the parts of a message from a buffer. Throws INVALID_ARGUMENT. */
export class WireReader {
  readonly #buffer: Buffer;
  /** Where the next read starts. */
  position: number;
  /** Where the current message ends. */
  end: number;
  /** The upper half of the number that {@link varint} has read last. */
  #high = 0;

  readonly #isExact: boolean;

  /** @param isExact Return 64-bit integers that are too long for a number as `bigint` rather than rounded. */
  constructor(bytes: Uint8Array, isExact = true) {
    this.#isExact = isExact;
    this.#buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.position = 0;
    this.end = bytes.byteLength;
  }

  /** Reads a varint and returns its lower 32 bits, unsigned. */
  varint(): number {
    const buffer = this.#buffer;
    const first = this.position < this.end ? (buffer[this.position++] ?? 0) : this.#fail();
    this.#high = 0;
    if (first < 0x80) return first;
    let low = first & 0x7f;
    let high = 0;
    for (let shift = 7; shift < 64; shift += 7) {
      if (this.position >= this.end) this.#fail();
      const byte = buffer[this.position++] ?? 0;
      const bits = byte & 0x7f;
      if (shift < 28) low |= bits << shift;
      else if (shift === 28) {
        low |= bits << 28;
        high = bits >> 4;
      } else high |= bits << (shift - 32);
      if (byte < 0x80) {
        this.#high = high >>> 0;
        return low >>> 0;
      }
    }
    throw invalid('proto: integer overflow');
  }

  #fail(): never {
    throw unexpectedEnd();
  }

  /** Reads a boolean. */
  bool(): boolean {
    return this.varint() !== 0 || this.#high !== 0;
  }

  /** Reads an int32. Longer numbers are cut, as in Go. */
  int32(): number {
    return this.varint() | 0;
  }

  /** Reads an int64; a `bigint` when a number would not be exact. */
  int64(): number | bigint {
    const low = this.varint();
    const high = this.#high | 0;
    const value = high * TWO_32 + low;
    return Number.isSafeInteger(value) || !this.#isExact ? value : (BigInt(high) << 32n) | BigInt(low);
  }

  /** Reads a uint64; a `bigint` when a number would not be exact. */
  uint64(): number | bigint {
    const low = this.varint();
    const value = this.#high * TWO_32 + low;
    return Number.isSafeInteger(value) || !this.#isExact ? value : (BigInt(this.#high) << 32n) | BigInt(low);
  }

  /** Reads a length and returns where the content ends. */
  delimited(): number {
    const low = this.varint();
    if (this.#high >= 2 ** 31) throw invalid('proto: negative length found during unmarshaling');
    const stop = this.position + this.#high * TWO_32 + low;
    if (stop > this.end) throw unexpectedEnd();
    return stop;
  }

  /** Reads a byte string. The result is a view of the input. */
  bytes(): Buffer {
    const stop = this.delimited();
    const content = this.#buffer.subarray(this.position, stop);
    this.position = stop;
    return content;
  }

  /** Reads a text. Every byte that is not UTF-8 becomes U+FFFD, as when Go writes such a text to JSON. */
  text(): string {
    const start = this.position;
    const stop = this.delimited();
    // Most texts are short; a loop is faster than the call into the decoder.
    if (stop - this.position < 16 && start + 1 === this.position) {
      const short = this.#shortText(stop);
      if (short !== undefined) return short;
    }
    const content = this.#buffer.subarray(this.position, stop);
    this.position = stop;
    return decodeUtf8(content);
  }

  #shortText(stop: number): string | undefined {
    let text = '';
    for (let i = this.position; i < stop; i++) {
      const byte = this.#buffer[i] ?? 0;
      if (byte >= 0x80) return undefined;
      text += String.fromCharCode(byte);
    }
    this.position = stop;
    return text;
  }

  /** Skips a field that the schema does not have, from its tag at `start` to `stop` at most. */
  skip(start: number, stop: number = this.end): void {
    this.position = start;
    let depth = 0;
    do {
      if (this.position >= this.end) this.#fail();
      const wireType = this.varint() & 7;
      if (wireType === 0) this.varint();
      else if (wireType === 1) this.position += 8;
      else if (wireType === 2) this.position = this.delimited();
      else if (wireType === 3) depth++;
      else if (wireType === 4) {
        if (depth === 0) throw invalid('proto: unexpected end of group');
        depth--;
      } else if (wireType === 5) this.position += 4;
      else throw invalid(`proto: illegal wireType ${wireType}`);
    } while (depth > 0);
    if (this.position > stop) this.#fail();
  }

  /** Reads a tag and returns the field number; the wire type is in {@link wireType}. */
  tag(messageName: string): number {
    const low = this.varint();
    this.wireType = low & 7;
    const number = (this.#high << 29) | (low >>> 3);
    if (this.wireType === 4) throw invalid(`proto: ${messageName}: wiretype end group for non-group`);
    if (number <= 0) {
      const wire = (BigInt(this.#high) << 32n) | BigInt(low);
      throw invalid(`proto: ${messageName}: illegal tag ${number} (wire type ${wire})`);
    }
    return number;
  }

  /** Reads the field number of a tag in a map entry. Go does not check these tags. */
  entryTag(): number {
    return this.varint() >>> 3;
  }

  /** The wire type of the tag that was read last. */
  wireType = 0;
}

/**
 * Calls `read` for every field of a message, for types that are not in the schema. It returns false when it did not
 * read the field, which is then skipped.
 */
export function readFields(
  bytes: Uint8Array,
  messageName: string,
  read: (number: number, reader: WireReader) => boolean,
): void {
  const reader = new WireReader(bytes);
  while (reader.position < reader.end) {
    const start = reader.position;
    const number = reader.tag(messageName);
    if (!read(number, reader)) reader.skip(start);
  }
}

/** Decodes UTF-8 like Go: every wrong byte becomes one U+FFFD. */
export function decodeUtf8(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  // Node replaces a whole broken sequence by one character, so the slow way is needed only when there is one.
  if (!text.includes('\uFFFD')) return text;
  const parts: string[] = [];
  let valid = 0;
  for (let i = 0; i < bytes.length; ) {
    const size = sequenceLength(bytes, i);
    i += size || 1;
    if (size > 0) continue;
    parts.push(bytes.toString('utf8', valid, i - 1), '\uFFFD');
    valid = i;
  }
  return parts.join('') + bytes.toString('utf8', valid);
}

/** Length of the valid UTF-8 sequence at `at`, or 0. */
function sequenceLength(bytes: Buffer, at: number): number {
  const first = bytes[at] ?? 0;
  if (first < 0x80) return 1;
  const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : 2;
  if (first < 0xc2 || first > 0xf4 || at + size > bytes.length) return 0;
  // The second byte has a smaller range after some first bytes: no overlong forms, surrogates or too large numbers.
  const second = bytes[at + 1] ?? 0;
  const lowest = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const highest = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (second < lowest || second > highest) return 0;
  for (let i = 2; i < size; i++) if (((bytes[at + i] ?? 0) & 0xc0) !== 0x80) return 0;
  return size;
}

/**
 * Writes a message from its end to its start.
 *
 * A nested message comes after its length, so when writing backwards the length is known in time.
 */
export class WireWriter {
  #buffer: Buffer;
  /** Index of the first byte that is written. */
  #start: number;

  constructor(size = 1024) {
    this.#buffer = Buffer.allocUnsafe(size);
    this.#start = size;
  }

  /** How many bytes there are. */
  get length(): number {
    return this.#buffer.length - this.#start;
  }

  /** The message. The result is a view: do not write any more. */
  finish(): Buffer {
    return this.#buffer.subarray(this.#start);
  }

  /** Makes room in front and returns where it begins. */
  #reserve(size: number): number {
    if (size > this.#start) {
      const used = this.length;
      const grown = Buffer.allocUnsafe(Math.max(this.#buffer.length * 2, used + size));
      this.#buffer.copy(grown, grown.length - used, this.#start);
      this.#buffer = grown;
      this.#start = grown.length - used;
    }
    this.#start -= size;
    return this.#start;
  }

  /** Writes an unsigned number below 2^53. */
  unsigned(value: number): void {
    if (value < 0x80) {
      const at = this.#reserve(1);
      this.#buffer[at] = value;
      return;
    }
    this.#varint(value >>> 0, Math.floor(value / TWO_32));
  }

  /** Writes any 64-bit integer; negative ones in two's complement. */
  integer(value: number | bigint): void {
    if (typeof value === 'number') {
      if (value >= 0) this.unsigned(value);
      else this.#varint(value >>> 0, Math.floor(value / TWO_32) >>> 0);
      return;
    }
    const bits = BigInt.asUintN(64, value);
    this.#varint(Number(bits & 0xffffffffn), Number(bits >> 32n));
  }

  #varint(low: number, high: number): void {
    const bits = high > 0 ? 64 - Math.clz32(high) : 32 - Math.clz32(low);
    const size = Math.max(1, Math.ceil(bits / 7));
    let at = this.#reserve(size);
    let lower = low;
    let upper = high;
    for (let i = 1; i < size; i++) {
      this.#buffer[at++] = (lower & 0x7f) | 0x80;
      lower = ((lower >>> 7) | (upper << 25)) >>> 0;
      upper >>>= 7;
    }
    this.#buffer[at] = lower;
  }

  /** Writes a tag. Goes last, because writing is backwards. */
  tag(number: number, wireType: number): void {
    this.unsigned(number * 8 + wireType);
  }

  /** Writes bytes without a length. */
  raw(bytes: Uint8Array): void {
    // First, because it may replace the buffer.
    const at = this.#reserve(bytes.length);
    this.#buffer.set(bytes, at);
  }

  /** Writes a byte string with its length. */
  bytes(bytes: Uint8Array): void {
    this.raw(bytes);
    this.unsigned(bytes.length);
  }

  /** Writes a text with its length. */
  text(text: string): void {
    const size = Buffer.byteLength(text);
    const at = this.#reserve(size);
    this.#buffer.write(text, at, size);
    this.unsigned(size);
  }
  /** Writes a text field. */
  textField(number: number, text: string): void {
    this.text(text);
    this.tag(number, DELIMITED);
  }

  /** Writes a field with a message. `write` has to write its fields, the last one first. */
  messageField(number: number, write: () => void): void {
    const before = this.length;
    write();
    this.unsigned(this.length - before);
    this.tag(number, DELIMITED);
  }
}
