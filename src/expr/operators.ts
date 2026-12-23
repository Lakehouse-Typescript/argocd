/** The operators, with Go's rules for which types go together and the messages for those that do not. */
import { pow } from '../jq/math.ts';
import { compareStrings } from '../jq/values.ts';
import type { Budget } from './budget.ts';
import { panic } from './errors.ts';
import { bindMethod } from './methods.ts';
import { GoDuration, GoLocation, GoTime } from './time.ts';
import {
  ByteView,
  entriesOf,
  float,
  formatValue,
  GoMap,
  GoNumber,
  GoSlice,
  type Int,
  int,
  isFunction,
  isMap,
  isNil,
  isNullish,
  isPlainObject,
  itemsOf,
  kindName,
  mapKey,
  sizeOf,
  toFloat,
  toInteger,
  truncate,
  typeName,
  wrongType,
} from './values.ts';

const invalid = (a: unknown, operator: string, b: unknown): never =>
  panic(`invalid operation: ${typeName(a)} ${operator} ${typeName(b)}`);

export const asString = (value: unknown): string =>
  typeof value === 'string' ? value : wrongType(value, 'string');
export const asBool = (value: unknown): boolean =>
  typeof value === 'boolean' ? value : wrongType(value, 'bool');

// Arithmetic. Integers wrap around at 64 bits, like in Go.

function arithmetic(
  a: unknown,
  b: unknown,
  onNumbers: (x: number, y: number) => number,
  onBigInts: (x: bigint, y: bigint) => bigint,
): unknown {
  const [x, y] = [toInteger(a), toInteger(b)];
  if (x !== undefined && y !== undefined) {
    if (typeof x === 'number' && typeof y === 'number') {
      const result = onNumbers(x, y);
      if (Number.isSafeInteger(result)) return result + 0;
    }
    return int(onBigInts(BigInt(x), BigInt(y)));
  }
  const [f, g] = [toFloat(a), toFloat(b)];
  return f === undefined || g === undefined ? undefined : float(onNumbers(f, g));
}

const sum = (a: unknown, b: unknown): unknown =>
  arithmetic(
    a,
    b,
    (x, y) => x + y,
    (x, y) => x + y,
  );

export function add(a: unknown, b: unknown, budget?: Budget): unknown {
  if (typeof a === 'string' && typeof b === 'string') {
    budget?.stepText(a.length + b.length);
    return a + b;
  }
  if (a instanceof GoTime && b instanceof GoDuration) return a.Add(b);
  if (a instanceof GoDuration && b instanceof GoTime) return b.Add(a);
  if (a instanceof GoDuration && b instanceof GoDuration)
    return new GoDuration(a.nanoseconds + b.nanoseconds);
  return sum(a, b) ?? invalid(a, '+', b);
}

export function subtract(a: unknown, b: unknown): unknown {
  if (a instanceof GoTime && b instanceof GoTime) return a.Sub(b);
  if (a instanceof GoTime && b instanceof GoDuration) return a.Add(new GoDuration(-b.nanoseconds));
  if (a instanceof GoDuration && b instanceof GoDuration)
    return new GoDuration(a.nanoseconds - b.nanoseconds);
  const difference = arithmetic(
    a,
    b,
    (x, y) => x - y,
    (x, y) => x - y,
  );
  return difference ?? invalid(a, '-', b);
}

export function multiply(a: unknown, b: unknown): unknown {
  if (a instanceof GoDuration || b instanceof GoDuration) {
    const [x, y] = [a, b].map((side) =>
      side instanceof GoDuration ? int(side.nanoseconds) : (toInteger(side) ?? toFloat(side)),
    );
    if (x === undefined || y === undefined) return invalid(a, '*', b);
    const isWhole = [a, b].every((side) => side instanceof GoDuration || toInteger(side) !== undefined);
    // A float times a duration is a float.
    return isWhole ? new GoDuration(BigInt(x) * BigInt(y)) : float(Number(x) * Number(y));
  }
  const product = arithmetic(
    a,
    b,
    (x, y) => x * y,
    (x, y) => x * y,
  );
  return product ?? invalid(a, '*', b);
}

export function divide(a: unknown, b: unknown): unknown {
  const [x, y] = [toFloat(a), toFloat(b)];
  return x === undefined || y === undefined ? invalid(a, '/', b) : float(x / y);
}

export function modulo(a: unknown, b: unknown): unknown {
  const [x, y] = [toInteger(a), toInteger(b)];
  if (x === undefined || y === undefined) return invalid(a, '%', b);
  if (compareInts(y, 0) === 0) return panic('runtime error: integer divide by zero');
  return typeof x === 'number' && typeof y === 'number' ? int(x % y) : int(BigInt(x) % BigInt(y));
}

export const exponent = (a: unknown, b: unknown): unknown => float(pow(toFloat64(a), toFloat64(b)));

export function negate(value: unknown): unknown {
  if (value instanceof GoNumber && !value.type.startsWith('time.')) {
    if (value.type === 'uint8') return new GoNumber('uint8', -Number(value.value) & 255);
    if (value.type === 'int64') return new GoNumber('int64', int(-BigInt(value.value)));
    return float(-Number(value.value));
  }
  if (typeof value === 'number') return toInteger(value) === undefined ? float(-value) : int(-value);
  if (typeof value === 'bigint') return int(-value);
  return panic(`invalid operation: - ${typeName(value)}`);
}

/** Converts a number to an `int`. */
export function toInt(value: unknown): Int {
  const whole = toInteger(value);
  if (whole !== undefined) return whole;
  const number = toFloat(value);
  return number === undefined ? panic(`invalid operation: int(${typeName(value)})`) : truncate(number);
}

const toFloat64 = (value: unknown): number =>
  toFloat(value) ?? panic(`invalid operation: float(${typeName(value)})`);

// Comparison.

export const compareInts = (a: Int, b: Int): number => (a < b ? -1 : a > b ? 1 : 0);

/** Negative, zero, positive, or NaN when neither is less; `undefined` when the types do not go together. */
function order(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'string' && typeof b === 'string') return compareStrings(a, b);
  const [x, y] = [toInteger(a), toInteger(b)];
  if (x !== undefined && y !== undefined) return compareInts(x, y);
  const [f, g] = [toFloat(a), toFloat(b)];
  if (f !== undefined && g !== undefined) return f < g ? -1 : f > g ? 1 : f === g ? 0 : Number.NaN;
  if (a instanceof GoTime && b instanceof GoTime) return a.Compare(b);
  if (a instanceof GoDuration && b instanceof GoDuration) return compareInts(a.nanoseconds, b.nanoseconds);
  return undefined;
}

export const less = (a: unknown, b: unknown): boolean => (order(a, b) ?? invalid(a, '<', b)) < 0;
export const more = (a: unknown, b: unknown): boolean => (order(a, b) ?? invalid(a, '>', b)) > 0;
export const lessOrEqual = (a: unknown, b: unknown): boolean => (order(a, b) ?? invalid(a, '<=', b)) <= 0;
export const moreOrEqual = (a: unknown, b: unknown): boolean => (order(a, b) ?? invalid(a, '>=', b)) >= 0;

/** Slices whose elements are compared by value when one of the two is a `[]interface {}`. */
const COMPARABLE_SLICES = new Set(['[]interface {}', '[]string', '[]int', '[]uint8']);

function equalTexts(a: string, b: string, budget: Budget): boolean {
  if (a.length !== b.length) return false;
  budget.stepText(a.length);
  return a === b;
}

export function equal(a: unknown, b: unknown, budget: Budget): boolean {
  budget.step(1);
  if (typeof a === 'string' && typeof b === 'string') return equalTexts(a, b, budget);
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b;
  const isOrdered = order(a, b);
  if (isOrdered !== undefined) return isOrdered === 0;
  const [left, right] = [itemsOf(a), itemsOf(b)];
  if (left !== undefined && right !== undefined) {
    const types = [typeName(a), typeName(b)];
    const isLoose = types.includes('[]interface {}') || types[0] === types[1];
    if (isLoose && types.every((type) => COMPARABLE_SLICES.has(type))) {
      return left.length === right.length && left.every((item, i) => equal(item, right[i], budget));
    }
  }
  return (isNil(a) && isNil(b)) || deepEqual(a, b, budget);
}

/** `reflect.DeepEqual`: types must agree at every level. */
function deepEqual(a: unknown, b: unknown, budget: Budget): boolean {
  budget.step(1);
  if (isNil(a) !== isNil(b) || typeName(a) !== typeName(b)) return false;
  // Go does not look into a map or slice that is the same on both sides.
  if (a === b && typeof a === 'object') return true;
  const [left, right] = [itemsOf(a), itemsOf(b)];
  if (left !== undefined && right !== undefined) {
    return left.length === right.length && left.every((item, i) => deepEqual(item, right[i], budget));
  }
  if (isMap(a) && isMap(b)) {
    return (
      sizeOf(a) === sizeOf(b) &&
      entriesOf(a).every(([key, value]) => hasKey(b, key) && deepEqual(value, elementAt(b, key), budget))
    );
  }
  if (a instanceof GoTime && b instanceof GoTime) return a.Equal(b) && a.location.name === b.location.name;
  if (a instanceof GoLocation && b instanceof GoLocation) return a.name === b.name;
  // `time.Month` and `time.Weekday` have no order among the operators.
  if (a instanceof GoNumber && b instanceof GoNumber) return a.value === b.value;
  if (isFunction(a)) return false;
  if (typeof a === 'string' && typeof b === 'string') return equalTexts(a, b, budget);
  return a === b || order(a, b) === 0;
}

// Access.

const hasKey = (map: GoMap | Record<string, unknown>, key: unknown): boolean =>
  map instanceof GoMap ? map.has(key) : Object.hasOwn(map, mapKey(key));

function elementAt(map: GoMap | Record<string, unknown>, key: unknown): unknown {
  if (!(map instanceof GoMap)) {
    const name = mapKey(key);
    return Object.hasOwn(map, name) ? map[name] : null;
  }
  return map.has(key) ? map.get(key) : zeroElement(map.type);
}

/** What a Go map has for a missing key. The values are anything, but for the results of `groupBy` and for texts. */
function zeroElement(type: string): unknown {
  if (type.endsWith('[]interface {}')) return new GoSlice('[]interface {}', [], true);
  return type.endsWith(']string') ? '' : null;
}

/** Turns an index, which may count from the end, into a position; `undefined` when it is outside. */
function positionOf(index: Int, length: number): number | undefined {
  const position = compareInts(index, 0) < 0 ? Number(index) + length : Number(index);
  return position >= 0 && position < length ? position : undefined;
}

/** The element of an array or the byte of a string at a position. */
export const pick = (from: readonly unknown[] | ByteView, position: number): unknown =>
  from instanceof ByteView ? new GoNumber('uint8', from.at(position)) : from[position];

/** What an array or string is made of, or `undefined` for anything else. */
export const sequenceOf = (value: unknown): readonly unknown[] | ByteView | undefined =>
  typeof value === 'string' ? new ByteView(value) : itemsOf(value);

/** `from.key` and `from[key]`. Only own properties of plain objects and listed methods can be reached. */
export function fetch(from: unknown, key: unknown): unknown {
  if (isPlainObject(from)) return elementAt(from, key) ?? null;
  if (typeof key === 'string') {
    const method = bindMethod(from, key);
    if (method !== undefined) return method;
  }
  const sequence = sequenceOf(from);
  if (sequence !== undefined) {
    const index = toInt(key);
    const position = positionOf(index, sequence.length);
    if (position !== undefined) return pick(sequence, position) ?? null;
    const shown = compareInts(index, 0) < 0 ? Number(index) + sequence.length : index;
    return panic(`index out of range: ${shown} (array length is ${sequence.length})`);
  }
  if (from instanceof GoMap) return elementAt(from, key);
  if (from instanceof GoTime || from instanceof GoLocation) asString(key);
  return panic(`cannot fetch ${formatValue(key)} from ${typeName(from)}`);
}

/** The function `get`: like {@link fetch}, but nil when there is nothing. */
export function get(from: unknown, key: unknown): unknown {
  if (isNullish(from)) return null;
  if (typeof key === 'string') {
    const method = bindMethod(from, key);
    if (method !== undefined) return method;
  }
  const sequence = sequenceOf(from);
  if (sequence !== undefined) {
    const position = positionOf(toInt(key), sequence.length);
    return position === undefined ? null : (pick(sequence, position) ?? null);
  }
  if (isMap(from)) return hasKey(from, key) ? (elementAt(from, key) ?? null) : null;
  if (from instanceof GoTime) asString(key);
  return null;
}

/** `value[from:to]`. Limits outside of the value are moved to its ends. */
export function slice(value: unknown, from: unknown, to: unknown, budget: Budget): unknown {
  const sequence = sequenceOf(value);
  if (sequence === undefined) return panic(`cannot slice ${formatValue(from, budget)}`);
  const { length } = sequence;
  const limit = (index: Int): number => {
    const position = compareInts(index, 0) < 0 ? Number(index) + length : Number(index);
    return Math.min(Math.max(position, 0), length);
  };
  const start = limit(toInt(from));
  const end = limit(toInt(to));
  budget.stepText(length);
  if (sequence instanceof ByteView) return sequence.slice(Math.min(start, end), end);
  return new GoSlice(sliceType(value), sequence.slice(Math.min(start, end), end), isNil(value));
}

/** The type of a slice of an array or slice. */
export const sliceType = (value: unknown): string => typeName(value).replace(/^\[\d*\]/, '[]');

/** The length that a missing upper limit of a slice stands for. Strings are measured in bytes. */
export function lengthOf(value: unknown): number {
  const sequence = sequenceOf(value);
  if (sequence !== undefined) return sequence.length;
  if (isMap(value)) return sizeOf(value);
  return panic(`invalid argument for len (type ${typeName(value)})`);
}

export function isIn(needle: unknown, container: unknown, budget: Budget): boolean {
  if (isNullish(container)) return false;
  const items = itemsOf(container);
  if (items !== undefined) return items.some((item) => equal(item, needle, budget));
  if (isMap(container)) return hasKey(container, needle);
  if (container instanceof GoLocation) return false;
  if (kindName(container) === 'struct') {
    if (typeof needle === 'string') return false;
    return panic(`cannot use ${typeName(needle)} as field name of ${typeName(container)}`);
  }
  return panic(`operator "in" not defined on ${typeName(container)}`);
}
