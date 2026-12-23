/** The operators of jq on values of any type. */
import type { Budget } from './budget.ts';
import { JqError } from './errors.ts';
import { faults } from './fault.ts';
import { split } from './go-strings.ts';
import {
  compare,
  getKey,
  int64Of,
  isInteger,
  isNumber,
  isObject,
  type JqNumber,
  type JqObject,
  normalizeBigInt,
  plain,
  setKey,
  sortedKeys,
  toInt,
} from './values.ts';

/** Arithmetic on large integers costs time in proportion to these sizes. */
const BIGINT_COSTS: readonly (readonly [limit: bigint, cost: number])[] = [
  [2n ** 1024n, 4],
  [2n ** 16_384n, 256],
  [2n ** 131_072n, 4096],
  [2n ** 1_000_000n, 65_536],
];

function checkedBigInt(budget: Budget, value: bigint): JqNumber {
  for (const [limit, cost] of BIGINT_COSTS) {
    if (value < limit && value > -limit) {
      budget.step(cost);
      return normalizeBigInt(value);
    }
  }
  throw new JqError('budget', 'integer is too large');
}

type NumberOperator = '+' | '-' | '*';

const onFloats = (op: NumberOperator, l: number, r: number): number =>
  op === '+' ? l + r : op === '-' ? l - r : l * r;

const onIntegers = (op: NumberOperator, l: bigint, r: bigint): bigint =>
  op === '+' ? l + r : op === '-' ? l - r : l * r;

const isWhole = (value: JqNumber): boolean => typeof value === 'bigint' || isInteger(value);

/** Integers give integers of any size; anything else is computed in floating point. */
function arithmetic(budget: Budget, op: NumberOperator, l: JqNumber, r: JqNumber): JqNumber {
  if (typeof l === 'number' && typeof r === 'number') {
    const result = onFloats(op, l, r);
    // The integer product of 0 and -1 is 0, not -0.
    if (Number.isSafeInteger(result)) return result === 0 && isInteger(l) && isInteger(r) ? 0 : result;
  }
  if (!isWhole(l) || !isWhole(r)) return onFloats(op, Number(l), Number(r));
  return checkedBigInt(budget, onIntegers(op, BigInt(l), BigInt(r)));
}

const isEmpty = (object: JqObject): boolean => {
  for (const key in object) if (Object.hasOwn(object, key)) return false;
  return true;
};

/** Bytes per element that an array or object is taken to need. */
export const ARRAY_ITEM_BYTES = 8;
export const OBJECT_ENTRY_BYTES = 32;

export function add(budget: Budget, l: unknown, r: unknown): unknown {
  if (l === null) return r;
  if (r === null) return l;
  if (isNumber(l) && isNumber(r)) return arithmetic(budget, '+', l, r);
  if (typeof l === 'string' && typeof r === 'string') {
    budget.allocate(l.length + r.length);
    return l + r;
  }
  if (Array.isArray(l) && Array.isArray(r)) {
    if (l.length === 0) return r;
    if (r.length === 0) return l;
    budget.allocate((l.length + r.length) * ARRAY_ITEM_BYTES);
    return l.concat(r);
  }
  if (isObject(l) && isObject(r)) {
    if (isEmpty(l)) return r;
    if (isEmpty(r)) return l;
    const merged = { ...l, ...r };
    budget.allocate(Object.keys(merged).length * OBJECT_ENTRY_BYTES);
    return merged;
  }
  return faults.binary('add', l, r);
}

export function subtract(budget: Budget, l: unknown, r: unknown): unknown {
  if (isNumber(l) && isNumber(r)) return arithmetic(budget, '-', l, r);
  if (Array.isArray(l) && Array.isArray(r)) {
    return l.filter((item) => !r.some((removed) => compare(item, removed, budget) === 0));
  }
  return faults.binary('subtract', l, r);
}

function deepMerge(budget: Budget, l: JqObject, r: JqObject): JqObject {
  const merged = { ...l };
  const keys = Object.keys(r);
  budget.allocate((Object.keys(l).length + keys.length) * OBJECT_ENTRY_BYTES);
  for (const key of keys) {
    const own = getKey(merged, key);
    const other = r[key];
    setKey(merged, key, isObject(own) && isObject(other) ? deepMerge(budget, own, other) : other);
  }
  return merged;
}

const MAX_INT32 = 0x7fffffff;

function repeatString(budget: Budget, text: string, times: number): unknown {
  if (times < 0 || Number.isNaN(times)) return null;
  const count = Math.trunc(Math.min(times, MAX_INT32));
  if (Buffer.byteLength(text) * count >= MAX_INT32) return faults.repeatTooLarge(text, times);
  budget.allocate(text.length * count);
  return text.repeat(count);
}

export function multiply(budget: Budget, l: unknown, r: unknown): unknown {
  if (isNumber(l)) {
    if (isNumber(r)) return arithmetic(budget, '*', l, r);
    if (typeof r === 'string') return repeatString(budget, r, Number(l));
  }
  if (typeof l === 'string' && isNumber(r)) return repeatString(budget, l, Number(r));
  if (isObject(l) && isObject(r)) return deepMerge(budget, l, r);
  return faults.binary('multiply', l, r);
}

export function divide(budget: Budget, l: unknown, r: unknown): unknown {
  if (isNumber(l) && isNumber(r)) {
    if (Number(r) === 0) return faults.zeroDivision(l, r);
    if (typeof l === 'number' && typeof r === 'number') {
      const quotient = l / r;
      return quotient === 0 && isInteger(l) && isInteger(r) ? 0 : quotient;
    }
    if (isWhole(l) && isWhole(r) && BigInt(l) % BigInt(r) === 0n) {
      return checkedBigInt(budget, BigInt(l) / BigInt(r));
    }
    return Number(l) / Number(r);
  }
  if (typeof l === 'string' && typeof r === 'string') return l === '' ? [] : splitString(budget, l, r);
  return faults.binary('divide', l, r);
}

export function splitString(budget: Budget, text: string, separator: string): string[] {
  budget.step(text.length >>> 4);
  const parts = split(text, separator);
  budget.allocate(parts.length * ARRAY_ITEM_BYTES * 2);
  return parts;
}

export function modulo(budget: Budget, l: unknown, r: unknown): unknown {
  if (!isNumber(l) || !isNumber(r)) return faults.binary('modulo', l, r);
  if (Number.isNaN(l) || Number.isNaN(r)) return Number.NaN;
  if (isWhole(l) && isWhole(r) && (typeof l === 'bigint' || typeof r === 'bigint')) {
    if (r === 0) return faults.zeroModulo(l, r);
    return checkedBigInt(budget, BigInt(l) % BigInt(r));
  }
  // Floats are cut to 64-bit integers first.
  const dividend = toInt(l) as number;
  const divisor = toInt(r) as number;
  if (divisor === 0) return faults.zeroModulo(l, r);
  if (Number.isSafeInteger(dividend) && Number.isSafeInteger(divisor)) return (dividend % divisor) + 0;
  return normalizeBigInt(BigInt(int64Of(dividend)) % BigInt(int64Of(divisor)));
}

export const negate = (v: unknown): unknown => {
  if (typeof v === 'number') return 0 - v;
  return typeof v === 'bigint' ? normalizeBigInt(-v) : faults.unary('negate', v);
};

/** Adds up values like `add` and `join`: nulls are skipped, and containers are collected without copying. */
export function addAll(budget: Budget, values: Iterable<unknown>): unknown {
  let sum: unknown = null;
  for (const item of values) {
    const value = plain(item);
    budget.step(1);
    if (value === null) continue;
    if (Array.isArray(value) && (sum === null || Array.isArray(sum))) {
      budget.allocate(value.length * ARRAY_ITEM_BYTES);
      if (sum === null) sum = value.slice();
      else for (const element of value) (sum as unknown[]).push(element);
    } else if (isObject(value) && (sum === null || isObject(sum))) {
      budget.allocate(Object.keys(value).length * OBJECT_ENTRY_BYTES);
      if (sum === null) sum = { ...value };
      else for (const key of Object.keys(value)) setKey(sum as JqObject, key, value[key]);
    } else if (typeof value === 'string' && (sum === null || typeof sum === 'string')) {
      budget.allocate(value.length);
      sum = (sum ?? '') + value;
    } else {
      sum = add(budget, sum, value);
      if (!isNumber(sum) && typeof sum !== 'boolean') return sum;
    }
  }
  return sum;
}

/** `l | contains(r)`; a fault when the types differ. */
export function contains(budget: Budget, left: unknown, right: unknown): unknown {
  const l = plain(left);
  const r = plain(right);
  budget.step(1);
  if (isNumber(l) && isNumber(r)) return compare(l, r, budget) === 0;
  if (typeof l === 'string' && typeof r === 'string') {
    budget.step(l.length >>> 4);
    return l.includes(r);
  }
  if (Array.isArray(l) && Array.isArray(r)) {
    return r.every((wanted) => l.some((item) => contains(budget, item, wanted) === true));
  }
  if (isObject(l) && isObject(r)) {
    return Object.keys(r).every(
      (key) => Object.hasOwn(l, key) && contains(budget, getKey(l, key), getKey(r, key)) === true,
    );
  }
  return l === r ? true : faults.type1('contains', l, r);
}

/** The elements of an array, or the values of an object in key order. */
export function valuesOf(budget: Budget, v: unknown): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (!isObject(v)) return undefined;
  const keys = sortedKeys(v);
  budget.allocate(keys.length * ARRAY_ITEM_BYTES);
  return keys.map((key) => v[key] ?? null);
}

/** One step of `range`. */
export class RangeCursor {
  private current: JqNumber;
  private readonly end: JqNumber;
  private readonly step: JqNumber;
  private readonly direction: number;
  private readonly budget: Budget;

  constructor(budget: Budget, start: JqNumber, end: JqNumber, step: JqNumber) {
    this.budget = budget;
    this.current = start;
    this.end = end;
    this.step = step;
    this.direction = compare(step, 0, budget);
  }

  /** The next number, or `undefined` at the end. */
  next(): JqNumber | undefined {
    const value = this.current;
    if (this.direction * compare(value, this.end, this.budget) >= 0) return undefined;
    this.current = arithmetic(this.budget, '+', value, this.step);
    return value;
  }
}
