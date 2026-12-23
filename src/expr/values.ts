/**
 * The values expressions compute with, and the Go types behind them.
 *
 * Values from the environment are used as they are: `null` and `undefined` are nil, plain objects are maps with
 * string keys, and a number is an `int` when it is a safe integer and a `float64` otherwise. Values that need more
 * than JavaScript tells apart, such as the float `2.0` or a map with integer keys, get a class of their own.
 */

import { MONTHS, WEEKDAYS } from '../jq/civil-time.ts';
import { decodeUtf8 } from '../jq/go-strings.ts';
import { compareStrings, setKey } from '../jq/values.ts';
import { Budget } from './budget.ts';
import { panic } from './errors.ts';
import { GoDuration, GoLocation, GoTime } from './time.ts';

/** An `int`: a safe integer, or a bigint beyond that. */
export type Int = number | bigint;

/** The types of {@link GoNumber}s. */
export type NumberType = 'float64' | 'int64' | 'uint8' | 'time.Month' | 'time.Weekday';

/** A number whose type does not follow from its value: a float without a fraction, or an integer that is not an `int`. */
export class GoNumber {
  readonly type: NumberType;
  readonly value: Int;

  constructor(type: NumberType, value: Int) {
    this.type = type;
    this.value = value;
  }

  toString(): string {
    return formatValue(this);
  }

  toJSON(): number {
    return Number(this.value);
  }
}

/** An array made by the expression. */
export class GoSlice {
  /** Such as `[]interface {}` or `[]string`. */
  readonly type: string;
  readonly items: readonly unknown[];
  /** Go tells a nil slice from an empty one: `concat([]) == nil`. */
  readonly isNil: boolean;

  constructor(type: string, items: readonly unknown[], isNil = false) {
    this.type = type;
    this.items = items;
    this.isNil = isNil;
  }
}

/** A map made by the expression. */
export class GoMap {
  /** Such as `map[string]interface {}`. */
  readonly type: string;
  private readonly entries = new Map<string, [key: unknown, value: unknown]>();

  constructor(type: string) {
    this.type = type;
  }

  get size(): number {
    return this.entries.size;
  }

  get hasStringKeys(): boolean {
    return this.type.startsWith('map[string]');
  }

  get(key: unknown): unknown {
    return this.entries.get(this.hash(key, true))?.[1];
  }

  has(key: unknown): boolean {
    return this.entries.has(this.hash(key, true));
  }

  set(key: unknown, value: unknown): void {
    this.entries.set(this.hash(key), [key, value]);
  }

  /** Entries in the order Go prints them. */
  sorted(): [key: unknown, value: unknown][] {
    return [...this.entries.values()].sort(([a], [b]) => compareKeys(a, b));
  }

  /** A text that is equal for equal keys only. */
  private hash(key: unknown, isRead = false): string {
    if (this.type.startsWith('map[int]')) {
      if (key === null || key === undefined) return 'int 0';
      if (typeName(key) !== 'int') notAssignable(key, 'int');
    } else if (this.hasStringKeys) {
      return `string ${mapKey(key)}`;
    }
    // Go has another text for a key that is looked up in an empty map.
    const problem = isRead && this.size === 0 ? 'hash of unhashable type:' : UNHASHABLE;
    return hashKey(key, problem);
  }
}

const UNHASHABLE = 'runtime error: hash of unhashable type';

function notAssignable(value: unknown, type: string): never {
  return panic(`reflect.Value.MapIndex: value of type ${typeName(value)} is not assignable to type ${type}`);
}

/** The key that looks up a value in a map with string keys. nil stands for the empty string. */
export function mapKey(key: unknown): string {
  if (typeof key === 'string') return key;
  return key === null || key === undefined ? '' : notAssignable(key, 'string');
}

function hashKey(key: unknown, problem: string, budget: Budget = new Budget()): string {
  const type = typeName(key);
  if (key instanceof GoTime) return `${type} ${key.epochSeconds} ${key.nanosecond} ${key.location.name}`;
  if (key instanceof GoSlice && key.type.startsWith('[2]')) {
    const parts = key.items.map((item) => hashKey(item, problem, budget));
    const text = parts.map((part) => `${part.length}:${part}`).join('');
    budget.stepText(text.length);
    return `${type} ${text}`;
  }
  if (itemsOf(key) !== undefined || isMap(key) || isFunction(key)) {
    return panic(`${problem} ${type}`);
  }
  if (typeof key === 'string') return `${type} ${key}`;
  const text = formatValue(key);
  return `${type} ${text === '-0' ? '0' : text}`;
}

const TYPE_ORDER = ['<nil>', 'int', 'float64', 'string', 'bool'];

function compareKeys(a: unknown, b: unknown): number {
  const [left, right] = [typeName(a), typeName(b)];
  if (left !== right)
    return TYPE_ORDER.indexOf(left) - TYPE_ORDER.indexOf(right) || compareStrings(left, right);
  if (typeof a === 'string') return compareStrings(a, b as string);
  const [x, y] = [toFloat(a), toFloat(b)];
  return x === undefined || y === undefined ? compareStrings(formatValue(a), formatValue(b)) : x - y;
}

/** A method of a time or duration, taken with its receiver: `t.Format`. */
export class BoundMethod {
  readonly type: string;
  /** `isChecked` tells that the checker knows the type of the method, which decides some errors. */
  readonly call: (args: unknown[], isChecked: boolean) => unknown;

  constructor(type: string, call: BoundMethod['call']) {
    this.type = type;
    this.call = call;
  }
}

/** A function given by the caller in the environment. */
export type HostFunction = (...args: unknown[]) => unknown;

export const isNullish = (value: unknown): value is null | undefined => value === null || value === undefined;

/** Go's nil test, which is also true for a nil slice. */
export const isNil = (value: unknown): boolean =>
  isNullish(value) || (value instanceof GoSlice && value.isNil);

export const isFunction = (value: unknown): value is HostFunction | BoundMethod =>
  typeof value === 'function' || value instanceof BoundMethod;

/** An object without a class. Other objects are opaque to expressions. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  // The second test accepts the plain objects of other realms.
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export const isMap = (value: unknown): value is GoMap | Record<string, unknown> =>
  value instanceof GoMap || isPlainObject(value);

/** The elements of an array or slice, or `undefined` for anything else. */
export function itemsOf(value: unknown): readonly unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (value instanceof GoSlice) return value.items;
  if (value instanceof Uint8Array) return Array.from(value, (byte) => new GoNumber('uint8', byte));
  return undefined;
}

export const sizeOf = (value: GoMap | Record<string, unknown>): number =>
  value instanceof GoMap ? value.size : Object.keys(value).length;

/** The entries of a map in the order Go prints them. */
export function entriesOf(value: GoMap | Record<string, unknown>): [key: unknown, value: unknown][] {
  if (value instanceof GoMap) return value.sorted();
  return Object.keys(value)
    .sort(compareStrings)
    .map((key) => [key, value[key]]);
}

/** What `%T` prints. */
export function typeName(value: unknown): string {
  switch (typeof value) {
    case 'undefined':
      return '<nil>';
    case 'boolean':
      return 'bool';
    case 'string':
      return 'string';
    case 'bigint':
      return 'int';
    case 'number':
      return isInteger(value) ? 'int' : 'float64';
    case 'function':
      return 'func(...interface {}) interface {}';
  }
  if (value === null) return '<nil>';
  if (Array.isArray(value)) return '[]interface {}';
  if (
    value instanceof GoNumber ||
    value instanceof GoSlice ||
    value instanceof GoMap ||
    value instanceof BoundMethod
  ) {
    return value.type;
  }
  if (value instanceof GoTime) return 'time.Time';
  if (value instanceof GoDuration) return 'time.Duration';
  if (value instanceof GoLocation) return '*time.Location';
  if (value instanceof Uint8Array) return '[]uint8';
  return isPlainObject(value) ? 'map[string]interface {}' : 'struct {}';
}

/** Go's message for a value that is not of the type an operation needs. */
export const wrongType = (value: unknown, wanted: string): never =>
  panic(`interface conversion: interface {} is ${isNullish(value) ? 'nil' : typeName(value)}, not ${wanted}`);

/** What `reflect.Kind` prints. */
export function kindName(value: unknown): string {
  const type = typeName(value);
  if (type === '<nil>') return 'invalid';
  if (value instanceof GoTime) return 'struct';
  if (value instanceof GoDuration) return 'int64';
  if (type.startsWith('func')) return 'func';
  if (type.startsWith('map[')) return 'map';
  if (type.startsWith('[]')) return 'slice';
  if (type.startsWith('[')) return 'array';
  if (type.startsWith('*')) return 'ptr';
  if (type.startsWith('struct')) return 'struct';
  return type.startsWith('time.') ? 'int' : type;
}

// Numbers.

const isInteger = (value: number): boolean => Number.isSafeInteger(value) && !Object.is(value, -0);

/** An `int` from a computed value, wrapped around like Go does. */
export function int(value: Int): Int {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) return value + 0;
    return int(BigInt(value));
  }
  const wrapped = BigInt.asIntN(64, value);
  const small = Number(wrapped);
  return Number.isSafeInteger(small) ? small : wrapped;
}

/** A `float64` from a computed value. */
export const float = (value: number): unknown => (isInteger(value) ? new GoNumber('float64', value) : value);

/** The value of an integer of any built-in type, or `undefined`. */
export function toInteger(value: unknown): Int | undefined {
  if (typeof value === 'number') return isInteger(value) ? value : undefined;
  if (typeof value === 'bigint') return value;
  if (value instanceof GoNumber && (value.type === 'int64' || value.type === 'uint8')) return value.value;
  return undefined;
}

/** The value of a number of any built-in type as a float, or `undefined`. */
export function toFloat(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return value instanceof GoNumber && !value.type.startsWith('time.') ? Number(value.value) : undefined;
}

const MIN_INT64 = -(2n ** 63n);

/** Converts a float to an `int` the way Go does on amd64: what does not fit becomes the smallest integer. */
export const truncate = (value: number): Int =>
  Math.abs(value) < 2 ** 63 ? int(BigInt(Math.trunc(value))) : int(MIN_INT64);

/** Formats a float like `%v`. */
function formatFloat(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  if (Object.is(value, -0)) return '-0';
  const [mantissa = '', exponent = ''] = value.toExponential().split('e');
  const power = Number(exponent);
  if (power >= -4 && power < 6) return expand(value);
  return `${mantissa}e${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`;
}

/** Writes a float without an exponent. */
const expand = (value: number): string => {
  const text = String(value);
  if (!text.includes('e')) return text;
  const [mantissa = '', exponent = ''] = text.split('e-');
  const digits = mantissa.replace(/[-.]/g, '');
  return `${value < 0 ? '-' : ''}0.${'0'.repeat(Number(exponent) - 1)}${digits}`;
};

// Text.

/** What `%v` prints. */
export function formatValue(value: unknown, budget: Budget = new Budget()): string {
  budget.step(1);
  switch (typeof value) {
    case 'string':
      budget.stepText(value.length);
      return value;
    case 'number':
      return isInteger(value) ? String(value) : formatFloat(value);
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'undefined':
      return '<nil>';
    case 'function':
      return 'func';
  }
  if (value === null) return '<nil>';
  if (value instanceof GoNumber) return formatNumber(value);
  if (value instanceof GoTime || value instanceof GoDuration || value instanceof GoLocation)
    return value.String();
  const items = itemsOf(value);
  if (items !== undefined) return `[${items.map((item) => formatValue(item, budget)).join(' ')}]`;
  if (isMap(value)) {
    const entries = entriesOf(value).map(
      ([key, item]) => `${formatValue(key, budget)}:${formatValue(item, budget)}`,
    );
    return `map[${entries.join(' ')}]`;
  }
  return value instanceof BoundMethod ? 'func' : '{}';
}

function formatNumber({ type, value }: GoNumber): string {
  switch (type) {
    case 'float64':
      return formatFloat(Number(value));
    case 'time.Month':
      return MONTHS[Number(value) - 1] ?? `%!Month(${value})`;
    case 'time.Weekday':
      return WEEKDAYS[Number(value)] ?? `%!Weekday(${value})`;
    default:
      return String(value);
  }
}

const isAscii = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 0x80) return false;
  return true;
};

/** A string seen as the UTF-8 bytes that Go indexes, slices and measures. */
export class ByteView {
  readonly length: number;
  private readonly text: string;
  /** Absent when characters and bytes are the same. */
  private readonly bytes: Buffer | undefined;

  constructor(text: string) {
    this.text = text;
    this.bytes = isAscii(text) ? undefined : Buffer.from(text);
    this.length = this.bytes?.length ?? text.length;
  }

  at(index: number): number {
    return this.bytes?.[index] ?? this.text.charCodeAt(index);
  }

  /** Bytes that no longer form a character become U+FFFD. */
  slice(from: number, to: number): string {
    return this.bytes === undefined ? this.text.slice(from, to) : decodeUtf8(this.bytes.subarray(from, to));
  }
}

/** Converts an offset in UTF-16 units to one in bytes. */
export const byteOffset = (text: string, offset: number): number =>
  offset <= 0 ? offset : Buffer.byteLength(text.slice(0, offset));

// Results.

/** Turns a value into what callers get: plain numbers, arrays and objects, and a `Map` for a map with other keys. */
export function toPlain(value: unknown, done: Map<object, unknown> = new Map()): unknown {
  if (typeof value !== 'object' || value === null) return value ?? null;
  if (value instanceof GoNumber) return value.value;
  if (value instanceof BoundMethod) {
    return (...args: unknown[]): unknown => toPlain(value.call(args.map(fromHost), false));
  }
  if (!(value instanceof GoSlice) && !(value instanceof GoMap)) return value;
  // Shared parts stay shared, so that the result is no larger than what was computed.
  const known = done.get(value);
  if (known !== undefined) return known;
  if (value instanceof GoSlice) {
    const items: unknown[] = [];
    done.set(value, items);
    for (const item of value.items) items.push(toPlain(item, done));
    return items;
  }
  if (value.hasStringKeys) {
    const object: Record<string, unknown> = {};
    done.set(value, object);
    for (const [key, item] of value.sorted()) setKey(object, key as string, toPlain(item, done));
    return object;
  }
  const map = new Map<unknown, unknown>();
  done.set(value, map);
  for (const [key, item] of value.sorted()) map.set(toPlain(key, done), toPlain(item, done));
  return map;
}

/** Accepts the result of a function from the environment. */
export function fromHost(value: unknown): unknown {
  if (value instanceof Promise) return panic('function returned a promise; expressions cannot wait');
  if (value instanceof Map) {
    const map = new GoMap('map[interface {}]interface {}');
    for (const [key, item] of value) map.set(key, item);
    return map;
  }
  return value ?? null;
}
