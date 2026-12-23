/** Sprig's arithmetic. Integers are int64 and wrap around; the `f` variants calculate in decimal. */

import { randomInt } from 'node:crypto';
import type { Budget, CallContext } from '../context.ts';
import { Decimal } from '../decimal.ts';
import { sprint } from '../fmt.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { parseInt64 } from '../strconv.ts';
import { GoError, GoSlice, goInt, type Value } from '../values.ts';
import { toFloat64, toInt, toInt64 } from './cast.ts';

const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);

/** `untilStep`: the numbers from `start` up or down to `stop`, without `stop`. */
function count(budget: Budget, start: bigint, stop: bigint, step: bigint): bigint[] {
  const distance = stop - start;
  if (distance === 0n || step === 0n || distance < 0n !== step < 0n) return [];
  const length = (distance + step + (step > 0n ? -1n : 1n)) / step;
  budget.spend(Number(length));
  return Array.from({ length: Number(length) }, (_, i) => start + BigInt(i) * step);
}

function numbers(budget: Budget, start: bigint, stop: bigint, step: bigint): GoSlice {
  return new GoSlice('int', count(budget, start, stop, step).map(goInt));
}

function seq({ budget }: CallContext, bounds: bigint[]): string {
  let [start, end] = [1n, 1n];
  let step: bigint | undefined;
  if (bounds.length === 1) [end] = bounds as [bigint];
  else if (bounds.length === 2) [start, end] = bounds as [bigint, bigint];
  else if (bounds.length === 3) [start, step, end] = bounds as [bigint, bigint, bigint];
  else return '';
  const direction = end < start ? -1n : 1n;
  if (step !== undefined && step > 0n && direction < 0n) return '';
  const text = count(budget, start, wrap(end + direction), step ?? direction).join(' ');
  budget.text(text.length);
  return text;
}

function divide(a: Value, b: Value): [bigint, bigint] {
  const divisor = toInt64(b);
  if (divisor === 0n) throw new GoError('runtime error: integer divide by zero');
  return [toInt64(a), divisor];
}

/** The first of the values that comes before all others in the order `precedes`. */
function best(precedes: (a: bigint, b: bigint) => boolean, first: Value, others: readonly Value[]): bigint {
  let result = toInt64(first);
  for (const value of others.map(toInt64)) if (precedes(value, result)) result = value;
  return result;
}

const max = (_: CallContext, first: Value, others: Value[]): bigint => best((a, b) => a > b, first, others);
const min = (_: CallContext, first: Value, others: Value[]): bigint => best((a, b) => a < b, first, others);

function calculate(
  first: Value,
  others: readonly Value[],
  step: (a: Decimal, b: Decimal) => Decimal,
): number {
  let result = Decimal.fromNumber(toFloat64(first));
  for (const other of others) result = step(result, Decimal.fromNumber(toFloat64(other)));
  return result.toNumber();
}

const add = (a: Decimal, b: Decimal): Decimal => a.add(b);

/** Go's `math.Pow(10, exponent)`, which rounds differently from JavaScript's operator. */
function powerOfTen(exponent: number): number {
  if (exponent === 0) return 1;
  if (exponent === 1) return 10;
  const size = Math.abs(exponent);
  if (size >= 2 ** 63) return exponent > 0 ? Number.POSITIVE_INFINITY : 0;
  // The result is `mantissa * 2 ** power`, and `square` runs through 10 ** (2 ** i).
  let mantissa = 1;
  let power = 0;
  let square = 0.625;
  let squarePower = 4;
  for (let rest = BigInt(size); rest !== 0n; rest >>= 1n) {
    if (squarePower > 4096) {
      power += squarePower;
      break;
    }
    if ((rest & 1n) === 1n) {
      mantissa *= square;
      power += squarePower;
    }
    square *= square;
    squarePower *= 2;
    if (square < 0.5) {
      square += square;
      squarePower--;
    }
  }
  return exponent > 0 ? scale(mantissa, power) : scale(1 / mantissa, -power);
}

/** `value * 2 ** power` rounded once, also where `2 ** power` itself is out of range. */
function scale(value: number, power: number): number {
  if (power > 1000)
    return power > 3000 ? value * Number.POSITIVE_INFINITY : value * 2 ** 1000 * 2 ** (power - 1000);
  return power < -1000 ? (power < -3000 ? 0 : value * 2 ** (power + 1000) * 2 ** -1000) : value * 2 ** power;
}

function round(_: CallContext, value: Value, places: bigint, options: number[]): number {
  const power = powerOfTen(Number(places));
  const scaled = power * toFloat64(value);
  const fraction = Number.isFinite(scaled) ? scaled % 1 : Number.NaN;
  return (fraction >= (options[0] ?? 0.5) ? Math.ceil(scaled) : Math.floor(scaled)) / power;
}

/** The arithmetic functions by name. */
export const NUMBERS: FunctionMap = new Map([
  ['atoi', defineFunction('string -> int', (_, text) => parseInt64(text, 10).value)],
  ['int64', defineFunction('any -> int64', (_, value) => toInt64(value))],
  ['int', defineFunction('any -> int', (_, value) => toInt(value))],
  ['float64', defineFunction('any -> float64', (_, value) => toFloat64(value))],
  [
    'toDecimal',
    defineFunction('any -> int64', ({ budget }, value) => {
      const parsed = parseInt64(sprint(budget, [value]), 8);
      return parsed.error === undefined ? parsed.value : 0n;
    }),
  ],
  ['seq', defineFunction('...int -> string', seq)],
  [
    'until',
    defineFunction('int -> ints', ({ budget }, stop) => numbers(budget, 0n, stop, stop < 0n ? -1n : 1n)),
  ],
  [
    'untilStep',
    defineFunction('int, int, int -> ints', ({ budget }, start, stop, step) =>
      numbers(budget, start, stop, step),
    ),
  ],
  ['add1', defineFunction('any -> int64', (_, value) => toInt64(value) + 1n)],
  [
    'add',
    defineFunction('...any -> int64', (_, values) =>
      values.reduce<bigint>((sum, v) => wrap(sum + toInt64(v)), 0n),
    ),
  ],
  ['sub', defineFunction('any, any -> int64', (_, a, b) => toInt64(a) - toInt64(b))],
  [
    'div',
    defineFunction('any, any -> int64', (_, a, b) => {
      const [dividend, divisor] = divide(a, b);
      return dividend / divisor;
    }),
  ],
  [
    'mod',
    defineFunction('any, any -> int64', (_, a, b) => {
      const [dividend, divisor] = divide(a, b);
      return dividend % divisor;
    }),
  ],
  [
    'mul',
    defineFunction('any, ...any -> int64', (_, first, others) =>
      others.reduce<bigint>((product, value) => wrap(product * toInt64(value)), toInt64(first)),
    ),
  ],
  [
    'randInt',
    defineFunction('int, int -> int', (_, low, high) => {
      const range = wrap(high - low);
      if (range <= 0n) throw new GoError('invalid argument to Intn');
      // `randomInt` takes ranges up to 2 ** 48; larger ones do not need every value.
      return low + BigInt(randomInt(Math.min(Number(range), 2 ** 48 - 1)));
    }),
  ],
  ['add1f', defineFunction('any -> float64', (_, value) => calculate(value, [1], add))],
  ['addf', defineFunction('...any -> float64', (_, values) => calculate(0, values, add))],
  [
    'subf',
    defineFunction('any, ...any -> float64', (_, a, others) => calculate(a, others, (x, y) => x.subtract(y))),
  ],
  [
    'divf',
    defineFunction('any, ...any -> float64', (_, a, others) => calculate(a, others, (x, y) => x.divide(y))),
  ],
  [
    'mulf',
    defineFunction('any, ...any -> float64', (_, a, others) => calculate(a, others, (x, y) => x.multiply(y))),
  ],
  ['biggest', defineFunction('any, ...any -> int64', max)],
  ['max', defineFunction('any, ...any -> int64', max)],
  ['min', defineFunction('any, ...any -> int64', min)],
  [
    'maxf',
    defineFunction('any, ...any -> float64', (_, a, others) =>
      others.map(toFloat64).reduce((x, y) => Math.max(x, y), toFloat64(a)),
    ),
  ],
  [
    'minf',
    defineFunction('any, ...any -> float64', (_, a, others) =>
      others.map(toFloat64).reduce((x, y) => Math.min(x, y), toFloat64(a)),
    ),
  ],
  ['ceil', defineFunction('any -> float64', (_, value) => Math.ceil(toFloat64(value)))],
  ['floor', defineFunction('any -> float64', (_, value) => Math.floor(toFloat64(value)))],
  ['round', defineFunction('any, int, ...float64 -> float64', round)],
]);
