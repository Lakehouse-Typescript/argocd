/** The functions of the standard library that work on strings and bytes. */
import { createHash } from 'node:crypto';
import { decodeBase64 } from './base64.ts';
import { binary, ternary, unary } from './define.ts';
import type { Machine, Task } from './machine.ts';
import { formatSixDecimals, formatVerbose } from './numbers.ts';
import { decodeUtf8, equalsFold, quoteJson, trimSpace } from './text.ts';
import { type Builtin, JArray, ready, typeOf, type Value } from './values.ts';

const MAX_CODE_POINT = 0x10ffff;

function hash(algorithm: string): Builtin {
  return unary('s', (machine, s) =>
    createHash(algorithm).update(machine.expectString(s), 'utf8').digest('hex'),
  );
}

function bytesToArray(machine: Machine, bytes: Uint8Array): JArray {
  machine.chargeCells(bytes.length);
  return new JArray(Array.from(bytes));
}

// Stripping

/** Whether a character is in a set of characters, given as a string or an array. */
function* isIn(
  machine: Machine,
  set: Value,
  character: string,
): Generator<Value | undefined, boolean, Value> {
  if (typeof set === 'string') {
    machine.charge(1 + (set.length >> 4));
    return set.includes(character);
  }
  if (!(set instanceof JArray)) machine.fail('std.member first argument must be an array or a string');
  for (const cell of set.cells) {
    if ((ready(cell) ?? (yield machine.force(cell))) === character) return true;
  }
  return false;
}

function* strip(machine: Machine, text: string, set: Value, left: boolean, right: boolean): Task {
  let start = 0;
  let end = text.length;
  while (left && start < end) {
    const character = String.fromCodePoint(text.codePointAt(start)!);
    if (!(yield* isIn(machine, set, character))) break;
    start += character.length;
  }
  while (right && start < end) {
    // The second half of a surrogate pair is never at the start of a well-formed string.
    const isPair = end > 1 && text.charCodeAt(end - 1) >= 0xdc00 && text.charCodeAt(end - 1) < 0xe000;
    const character = text.slice(isPair ? end - 2 : end - 1, end);
    if (!(yield* isIn(machine, set, character))) break;
    end -= character.length;
  }
  return text.slice(start, end);
}

function stripper(left: boolean, right: boolean): Builtin {
  return binary(['str', 'chars'], (machine: Machine, str, chars) => {
    if (typeof str !== 'string') machine.fail(`Unexpected type ${typeOf(str)}, expected string`);
    return str === '' ? str : machine.start(strip(machine, str, chars, left, right));
  });
}

// Splitting

/** Memory for a part of a string that has been split. */
const BYTES_PER_PART = 48;

function countOccurrences(text: string, part: string): number {
  let count = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) count++;
  return count;
}

/** Arguments of `splitLimit` and `splitLimitR`. The limit is never higher than the number of separators. */
function splitArguments(
  machine: Machine,
  name: string,
  str: Value,
  c: Value,
  maxSplits: Value,
): { text: string; separator: string; limit: number } {
  const text = machine.expectString(str);
  const separator = machine.expectString(c);
  const limit = machine.expectInteger(maxSplits);
  if (limit < -1) machine.fail(`std.${name} third parameter should be -1 or non-negative, got ${limit}`);
  if (separator === '') machine.fail(`std.${name} second parameter should have length 1 or greater, got 0`);
  const count = countOccurrences(text, separator);
  const splits = limit === -1 ? count : Math.min(count, limit);
  machine.chargeCells(splits + 1, BYTES_PER_PART);
  return { text, separator, limit: splits };
}

const splitLimit = ternary(['str', 'c', 'maxsplits'], (machine, str, c, maxSplits) => {
  const { text, separator, limit } = splitArguments(machine, 'splitLimit', str, c, maxSplits);
  const parts: string[] = [];
  let start = 0;
  while (parts.length < limit) {
    const at = text.indexOf(separator, start);
    parts.push(text.slice(start, at));
    start = at + separator.length;
  }
  parts.push(text.slice(start));
  return new JArray(parts);
});

const splitLimitR = ternary(['str', 'c', 'maxsplits'], (machine, str, c, maxSplits) => {
  const { text, separator, limit } = splitArguments(machine, 'splitLimitR', str, c, maxSplits);
  // The separators have been counted from the left, although the text is split from the right. This matters when
  // they overlap.
  const parts: string[] = [];
  let rest = text;
  while (parts.length < limit) {
    const at = rest.lastIndexOf(separator);
    parts.push(rest.slice(at + separator.length));
    rest = rest.slice(0, at);
  }
  parts.push(rest);
  return new JArray(parts.reverse());
});

function replaceAll(machine: Machine, str: Value, from: Value, to: Value): string {
  const text = machine.expectString(str);
  const old = machine.expectString(from);
  const replacement = machine.expectString(to);
  if (old === '') machine.fail("'from' string must not be zero length.");
  machine.chargeText(text.length + countOccurrences(text, old) * (replacement.length - old.length));
  return text.replaceAll(old, () => replacement);
}

function substring(machine: Machine, str: Value, from: Value, len: Value): string {
  const type = typeOf;
  if (typeof str !== 'string') machine.fail(`substr first parameter should be a string, got ${type(str)}`);
  if (typeof from !== 'number') machine.fail(`substr second parameter should be a number, got ${type(from)}`);
  if (!Number.isInteger(from)) {
    machine.fail(`substr second parameter should be an integer, got ${formatSixDecimals(from)}`);
  }
  if (from < 0) {
    machine.fail(`substr second parameter should be greater than zero, got ${formatSixDecimals(from)}`);
  }
  if (typeof len !== 'number') machine.fail(`substr third parameter should be a number, got ${type(len)}`);
  if ((len | 0) !== len) {
    machine.fail(`substr third parameter should be an integer, got ${formatSixDecimals(len)}`);
  }
  if (len < 0) machine.fail(`substr third parameter should be greater than zero, got ${len}`);
  return machine.text.slice(str, from, from + len);
}

// Bytes

function* encodeArray(machine: Machine, array: JArray): Task {
  const bytes = Buffer.alloc(array.cells.length);
  for (const [i, cell] of array.cells.entries()) {
    const value = ready(cell) ?? (yield machine.force(cell));
    if (typeof value !== 'number' || (value | 0) !== value) {
      machine.fail(`base64 encountered a non-integer value in the array, got ${typeOf(value)}`);
    }
    checkByte(machine, value);
    bytes[i] = value;
  }
  return bytes.toString('base64');
}

function checkByte(machine: Machine, value: number): void {
  if (value >= 0 && value <= 255) return;
  const range = '(must be 0 <= X <= 255)';
  machine.fail(`base64 encountered invalid codepoint value in the array ${range}, got ${value}`);
}

function encodeBase64(machine: Machine, input: Value): Value | undefined {
  if (input instanceof JArray) {
    machine.chargeCells(input.cells.length, 1);
    return machine.start(encodeArray(machine, input));
  }
  if (typeof input !== 'string') {
    machine.fail(`base64 can only base64 encode strings / arrays of single bytes, got ${typeOf(input)}`);
  }
  const wide = /[^\0-\xff]/u.exec(input);
  if (wide !== null) checkByte(machine, wide[0].codePointAt(0)!);
  return Buffer.from(input, 'utf8').toString('base64');
}

function decodedBytes(machine: Machine, input: Value): Buffer {
  if (typeof input !== 'string') machine.fail(`base64DecodeBytes requires a string, got ${typeOf(input)}`);
  const result = decodeBase64(input);
  return typeof result === 'string' ? machine.fail(result) : result;
}

function* decodeArray(machine: Machine, array: JArray): Task {
  const bytes = Buffer.alloc(array.cells.length);
  for (const [i, cell] of array.cells.entries()) {
    const byte = machine.expectInteger(ready(cell) ?? (yield machine.force(cell)));
    if (byte < 0 || byte > 255) machine.fail(`Bytes must be integers in range [0, 255], got ${byte}`);
    bytes[i] = byte;
  }
  return decodeUtf8(bytes);
}

function parseInteger(machine: Machine, str: Value): number {
  const text = machine.expectString(str);
  if (/^[-+]?[0-9]+$/.test(text)) {
    const value = BigInt(text.replace('+', ''));
    if (BigInt.asIntN(64, value) === value) return Number(value);
  }
  machine.fail(`${text} is not a base 10 integer`);
}

function character(machine: Machine, n: Value): string {
  const code = machine.expectNumber(n);
  if (code > MAX_CODE_POINT) machine.fail(`Invalid unicode codepoint, got ${formatVerbose(code)}`);
  if (code < 0) machine.fail(`Codepoints must be >= 0, got ${formatVerbose(code)}`);
  const whole = Math.trunc(code);
  return whole >= 0xd800 && whole <= 0xdfff ? '\ufffd' : String.fromCodePoint(whole);
}

function* escapeText(machine: Machine, value: Value): Task {
  return quoteJson((yield machine.toText(value)) as string);
}

export const TEXT_BUILTINS: ReadonlyMap<string, Builtin> = new Map([
  ['toString', unary('a', (machine, a) => machine.toText(a))],
  [
    'escapeStringJson',
    unary('str_', (machine, str) =>
      typeof str === 'string' ? quoteJson(str) : machine.start(escapeText(machine, str)),
    ),
  ],
  ['char', unary('n', character)],
  [
    'codepoint',
    unary('str', (machine, str) => {
      const text = machine.expectString(str);
      const length = machine.text.length(text);
      if (length !== 1) machine.fail(`codepoint takes a string of length 1, got length ${length}`);
      return text.codePointAt(0)!;
    }),
  ],
  ['md5', hash('md5')],
  ['sha1', hash('sha1')],
  ['sha256', hash('sha256')],
  ['sha512', hash('sha512')],
  ['sha3', hash('sha3-512')],
  ['lstripChars', stripper(true, false)],
  ['rstripChars', stripper(false, true)],
  ['stripChars', stripper(true, true)],
  ['substr', ternary(['str', 'from', 'len'], substring)],
  ['splitLimit', splitLimit],
  ['splitLimitR', splitLimitR],
  ['strReplace', ternary(['str', 'from', 'to'], replaceAll)],
  ['isEmpty', unary('str', (machine, str) => machine.expectString(str) === '')],
  [
    'equalsIgnoreCase',
    binary(['str1', 'str2'], (machine, a, b) => {
      const first = machine.expectString(a);
      return equalsFold(first, machine.expectString(b));
    }),
  ],
  ['trim', unary('str', (machine, str) => trimSpace(machine.expectString(str)))],
  ['parseInt', unary('str', parseInteger)],
  ['base64', unary('input', encodeBase64)],
  ['base64Decode', unary('str', (machine, str) => decodeUtf8(decodedBytes(machine, str)))],
  ['base64DecodeBytes', unary('str', (machine, str) => bytesToArray(machine, decodedBytes(machine, str)))],
  [
    'encodeUTF8',
    unary('str', (machine, str) => bytesToArray(machine, Buffer.from(machine.expectString(str), 'utf8'))),
  ],
  [
    'decodeUTF8',
    unary('arr', (machine, arr) => {
      const array = machine.expectArray(arr);
      machine.chargeCells(array.cells.length, 1);
      return machine.start(decodeArray(machine, array));
    }),
  ],
]);

export { bytesToArray };
