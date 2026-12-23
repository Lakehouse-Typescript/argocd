/** The numeric functions of the standard library. */
import { binary, unary } from './define.ts';
import * as go from './gomath.ts';
import { checkNumber } from './operators.ts';
import type { Builtin } from './values.ts';

function lift(compute: (x: number) => number, parameter = 'x'): Builtin {
  return unary(parameter, (machine, x) => checkNumber(machine, compute(machine.expectNumber(x))));
}

function lift2(names: readonly [string, string], compute: (x: number, y: number) => number): Builtin {
  return binary(names, (machine, x, y) => {
    const a = machine.expectNumber(x);
    return checkNumber(machine, compute(a, machine.expectNumber(y)));
  });
}

function predicate(test: (x: number) => boolean): Builtin {
  return unary('x', (machine, x) => test(machine.expectNumber(x)));
}

function isEven(x: number): boolean {
  return Math.trunc(x) % 2 === 0;
}

export const MATH_BUILTINS: ReadonlyMap<string, Builtin> = new Map([
  ['ceil', lift(Math.ceil)],
  ['floor', lift(Math.floor)],
  ['round', lift(go.round)],
  ['sqrt', lift(Math.sqrt)],
  ['hypot', lift2(['x', 'y'], go.hypot)],
  ['sin', lift(go.sin)],
  ['cos', lift(go.cos)],
  ['tan', lift(go.tan)],
  ['asin', lift(go.asin)],
  ['acos', lift(go.acos)],
  ['atan', lift(go.atan)],
  ['atan2', lift2(['y', 'x'], go.atan2)],
  ['log', lift(go.log)],
  ['exp', lift(go.exp)],
  ['pow', lift2(['x', 'n'], go.pow)],
  ['mantissa', lift((x) => go.frexp(x).fraction)],
  ['exponent', lift((x) => go.frexp(x).exponent)],
  ['isEven', predicate(isEven)],
  ['isOdd', predicate((x) => !isEven(x))],
  ['isInteger', predicate(Number.isInteger)],
  ['isDecimal', predicate((x) => !Number.isInteger(x))],
  [
    'modulo',
    binary(['x', 'y'], (machine, x, y) => {
      const dividend = machine.expectNumber(x);
      const divisor = machine.expectNumber(y);
      if (divisor === 0) machine.fail('Division by zero.');
      return checkNumber(machine, dividend % divisor);
    }),
  ],
]);
