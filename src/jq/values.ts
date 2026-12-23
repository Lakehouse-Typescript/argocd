/**
 * jq values: types, numbers, ordering and JSON encoding, with the semantics of gojq.
 *
 * A jq value is a plain JSON value. gojq keeps integers apart from floats and has integers of any size. Here an
 * integer is a `number` when it is a safe integer and a `bigint` beyond that; every other `number` is a float.
 */
import type { Budget } from './budget.ts';

/** A JSON object as the interpreter sees it. Look up keys with {@link getKey}, never directly. */
export type JqObject = Record<string, unknown>;
export type JqNumber = number | bigint;

const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;
const TWO_63 = 2 ** 63;

/**
 * A number from `fromjson` that is not spelled the way numbers are printed, such as `1.0`. gojq keeps the
 * spelling until something is computed with the number, so that `fromjson | tojson` does not change it. These
 * objects never leave the interpreter; {@link plain} gives the number.
 */
export class SpelledNumber {
  readonly text: string;
  readonly value: JqNumber;

  constructor(text: string, value: JqNumber) {
    this.text = text;
    this.value = value;
  }
}

/** The value itself, or the number behind a {@link SpelledNumber}. */
export const plain = (value: unknown): unknown =>
  typeof value === 'object' && value instanceof SpelledNumber ? value.value : value;

export const isObject = (value: unknown): value is JqObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof SpelledNumber);

export const isNumber = (value: unknown): value is JqNumber =>
  typeof value === 'number' || typeof value === 'bigint';

/** True for a number that gojq would hold as an integer. Negative zero only exists as a float. */
export const isInteger = (value: number): boolean => Number.isSafeInteger(value) && !Object.is(value, -0);

/** Turns a `bigint` that fits into a safe integer back into a `number`. */
export const normalizeBigInt = (value: bigint): JqNumber =>
  value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;

/** The value of an own key, or `null` when there is none. */
export const getKey = (object: JqObject, key: string): unknown =>
  Object.hasOwn(object, key) ? (object[key] ?? null) : null;

/** Sets an own key, also when the key is `__proto__`. */
export function setKey(object: JqObject, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true });
  } else {
    object[key] = value;
  }
}

/** The type name `type` returns. */
export function typeOf(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'boolean':
      return 'boolean';
    case 'number':
    case 'bigint':
      return 'number';
    case 'string':
      return 'string';
    default:
      return value instanceof SpelledNumber ? 'number' : 'object';
  }
}

/** Compares strings by code point, the order of Go's byte-wise comparison of UTF-8. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    // Surrogates encode code points above U+FFFF, so they sort after U+E000..U+FFFF.
    if (x >= 0xd800 && y >= 0xd800) {
      if (x <= 0xdfff) x += 0x10000;
      if (y <= 0xdfff) y += 0x10000;
    }
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : 1;
}

const SURROGATE = /[\ud800-\udfff]/;

/** The keys of an object in the order gojq visits them. */
export function sortedKeys(object: JqObject): string[] {
  const keys = Object.keys(object);
  if (keys.length < 2) return keys;
  keys.sort();
  return keys.some((key) => SURROGATE.test(key)) ? keys.sort(compareStrings) : keys;
}

const typeRank = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  if (value === false) return 1;
  if (value === true) return 2;
  if (typeof value === 'number' || typeof value === 'bigint') return 3;
  if (typeof value === 'string') return 4;
  return Array.isArray(value) ? 5 : 6;
};

/** Compares numbers: integers exactly, and as floats when one side is a float. NaN sorts below every number. */
function compareNumbers(l: JqNumber, r: JqNumber): number {
  if (typeof l === 'bigint' || typeof r === 'bigint') {
    const leftIsInt = typeof l === 'bigint' || isInteger(l);
    const rightIsInt = typeof r === 'bigint' || isInteger(r);
    if (!leftIsInt || !rightIsInt) return compareNumbers(Number(l), Number(r));
    return l < r ? -1 : l > r ? 1 : 0;
  }
  return l < r || Number.isNaN(l) ? -1 : l === r ? 0 : 1;
}

/** jq's total order: null < false < true < numbers < strings < arrays < objects. */
export function compare(left: unknown, right: unknown, budget: Budget): number {
  budget.step(1);
  const l = plain(left);
  const r = plain(right);
  const rank = typeRank(l);
  const other = typeRank(r);
  if (rank !== other) return rank < other ? -1 : 1;
  switch (rank) {
    case 3:
      return compareNumbers(l as JqNumber, r as JqNumber);
    case 4:
      return compareStrings(l as string, r as string);
    case 5: {
      const a = l as unknown[];
      const b = r as unknown[];
      const length = Math.min(a.length, b.length);
      for (let i = 0; i < length; i++) {
        const order = compare(a[i], b[i], budget);
        if (order !== 0) return order;
      }
      return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
    }
    case 6: {
      const a = l as JqObject;
      const b = r as JqObject;
      const keys = sortedKeys(a);
      const order = compare(keys, sortedKeys(b), budget);
      if (order !== 0) return order;
      for (const key of keys) {
        const result = compare(getKey(a, key), getKey(b, key), budget);
        if (result !== 0) return result;
      }
      return 0;
    }
    default:
      return 0;
  }
}

/** Converts to an integer the way Go does: truncates, and clamps to the range of int64. */
export function toInt(number: unknown): number | undefined {
  const value = plain(number);
  if (typeof value === 'bigint') {
    return value > MAX_INT64 ? TWO_63 : value < MIN_INT64 ? -TWO_63 : Number(value);
  }
  if (typeof value !== 'number') return undefined;
  if (value >= -TWO_63 && value < TWO_63) return Math.trunc(value) + 0;
  return value > 0 ? TWO_63 : -TWO_63;
}

/** The exact int64 behind a result of {@link toInt}, for error messages. */
export const int64Of = (value: number): JqNumber =>
  value >= TWO_63 ? MAX_INT64 : Number.isSafeInteger(value) ? value : BigInt(value);

export const toFloat = (value: unknown): number | undefined => {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return value instanceof SpelledNumber ? Number(value.value) : undefined;
};

/** Parses the number of a JSON text, and keeps its spelling when that would be lost. */
export function decodeNumber(text: string): JqNumber | SpelledNumber {
  const value = text === '-0' ? -0 : parseNumber(text);
  const printed = typeof value === 'bigint' ? String(value) : encodeNumber(value);
  return printed === text ? value : new SpelledNumber(text, value);
}

/** Parses a jq number literal. An integer literal keeps every digit. */
export function parseNumber(text: string): JqNumber {
  if (/^[+-]?\d+$/.test(text)) {
    const value = Number(text);
    // The integer literal -0 is 0; only a float can be negative zero.
    if (Number.isSafeInteger(value)) return value + 0;
    return normalizeBigInt(text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text.replace('+', '')));
  }
  return Number(text);
}

const encodeNumber = (value: number): string => {
  if (Number.isNaN(value)) return 'null';
  if (value === Number.POSITIVE_INFINITY) return '1.7976931348623157e+308';
  if (value === Number.NEGATIVE_INFINITY) return '-1.7976931348623157e+308';
  return Object.is(value, -0) ? '-0' : String(value);
};

const encodeString = (value: string): string => JSON.stringify(value).replaceAll('\x7f', '\\u007f');

/** Receives the pieces of a JSON text; returns false to stop the encoder early. */
type Sink = (piece: string) => boolean;

function encodeInto(value: unknown, sink: Sink, budget: Budget | undefined): boolean {
  budget?.step(1);
  switch (typeof value) {
    case 'number':
      return sink(encodeNumber(value));
    case 'string':
      return sink(encodeString(value));
    case 'boolean':
    case 'bigint':
      return sink(String(value));
    case 'object':
      break;
    default:
      return sink('null');
  }
  if (value === null) return sink('null');
  if (value instanceof SpelledNumber) return sink(value.text);
  if (Array.isArray(value)) {
    if (!sink('[')) return false;
    for (let i = 0; i < value.length; i++) {
      if (i > 0 && !sink(',')) return false;
      if (!encodeInto(value[i], sink, budget)) return false;
    }
    return sink(']');
  }
  if (!sink('{')) return false;
  let first = true;
  for (const key of sortedKeys(value as JqObject)) {
    if (!sink(`${first ? '' : ','}${encodeString(key)}:`)) return false;
    first = false;
    if (!encodeInto((value as JqObject)[key], sink, budget)) return false;
  }
  return sink('}');
}

/** Encodes a value as JSON like `tojson`: sorted keys, NaN as null, infinities as the largest float. */
export function encodeJson(value: unknown, budget?: Budget): string {
  let text = '';
  encodeInto(
    value,
    (piece) => {
      budget?.allocate(piece.length);
      text += piece;
      return true;
    },
    budget,
  );
  return text;
}

const utf8Length = (codePoint: number): number =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

/** Cuts `text` to at most `bytes` bytes of UTF-8 without splitting a character. */
function cutUtf8(text: string, bytes: number): string {
  let end = 0;
  let used = 0;
  for (const char of text) {
    used += utf8Length(char.codePointAt(0) as number);
    if (used > bytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

const PREVIEW_BYTES = 30;

/** The JSON of a value cut to 30 bytes, for error messages. */
export function preview(value: unknown): string {
  let text = '';
  encodeInto(
    typeof value === 'string' ? value.slice(0, 64) : value,
    (piece) => {
      text += piece;
      return text.length <= PREVIEW_BYTES;
    },
    undefined,
  );
  if (cutUtf8(text, PREVIEW_BYTES) === text) return text;
  const trailing =
    typeof value === 'string' ? ' ..."' : Array.isArray(value) ? ' ...]' : isObject(value) ? ' ...}' : ' ...';
  return cutUtf8(text, PREVIEW_BYTES - trailing.length) + trailing;
}

/** Type and preview of a value, for error messages. */
export const describe = (value: unknown): string =>
  value === null || value === undefined ? 'null' : `${typeOf(value)} (${preview(value)})`;
