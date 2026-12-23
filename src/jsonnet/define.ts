/** Shorthands for declaring library functions. */
import type { Machine } from './machine.ts';
import type { Builtin, FormalParameter, Value } from './values.ts';

type Outcome = Value | undefined;

function required(names: readonly string[]): FormalParameter[] {
  return names.map((name) => ({ name, optional: false }));
}

/** A function with one parameter. */
export function unary(name: string, run: (machine: Machine, x: Value) => Outcome): Builtin {
  return { parameters: required([name]), defaults: [], run: (machine, args) => run(machine, args[0]!) };
}

/** A function with two parameters. */
export function binary(
  names: readonly [string, string],
  run: (machine: Machine, x: Value, y: Value) => Outcome,
): Builtin {
  return {
    parameters: required(names),
    defaults: [],
    run: (machine, args) => run(machine, args[0]!, args[1]!),
  };
}

/** A function with three parameters. */
export function ternary(
  names: readonly [string, string, string],
  run: (machine: Machine, x: Value, y: Value, z: Value) => Outcome,
): Builtin {
  return {
    parameters: required(names),
    defaults: [],
    run: (machine, args) => run(machine, args[0]!, args[1]!, args[2]!),
  };
}

/** A parameter with a default value. `undefined` makes it optional without giving it a value. */
export interface OptionalParameter {
  readonly name: string;
  readonly value: Value | undefined;
}

/** A function whose last parameters are optional. */
export function general(
  names: readonly string[],
  optional: readonly OptionalParameter[],
  run: (machine: Machine, args: readonly (Value | undefined)[]) => Outcome,
): Builtin {
  return {
    parameters: [...required(names), ...optional.map(({ name }) => ({ name, optional: true }))],
    defaults: [...names.map(() => undefined), ...optional.map(({ value }) => value)],
    run,
  };
}
