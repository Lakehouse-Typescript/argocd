/** Declares the functions a template can call. */

import type { CallContext } from './context.ts';
import type { GoTime } from './time.ts';
import { ANY, GoFunction, GoInt, type GoMap, type GoSlice, type Ref, type Value } from './values.ts';

/** The type names of a signature, and what the implementation receives or returns for them. */
interface TypeNames {
  string: string;
  bool: boolean;
  int: bigint;
  int64: bigint;
  uint8: bigint;
  uint32: bigint;
  float64: number;
  /** `interface {}` */
  any: Value;
  /** `[]interface {}` */
  list: GoSlice;
  /** `[][]interface {}` */
  lists: GoSlice;
  /** `[]string` */
  strings: GoSlice;
  /** `[]int` */
  ints: GoSlice;
  /** `[]uint8` */
  bytes: GoSlice;
  /** `map[string]interface {}` */
  dict: GoMap;
  /** `map[string]string` */
  labels: GoMap;
  /** `time.Time` */
  time: GoTime;
  /** `time.Duration` */
  duration: bigint;
  /** `reflect.Value`: the argument as the engine found it, which tells a missing value from nil. */
  ref: Ref;
}

const INTEGERS: ReadonlySet<string> = new Set(['int', 'int64', 'uint8', 'uint32', 'time.Duration']);

const GO_TYPES: Readonly<Record<keyof TypeNames, string>> = {
  string: 'string',
  bool: 'bool',
  int: 'int',
  int64: 'int64',
  uint8: 'uint8',
  uint32: 'uint32',
  float64: 'float64',
  any: ANY,
  list: `[]${ANY}`,
  lists: `[][]${ANY}`,
  strings: '[]string',
  ints: '[]int',
  bytes: '[]uint8',
  dict: `map[string]${ANY}`,
  labels: 'map[string]string',
  time: 'time.Time',
  duration: 'time.Duration',
  ref: 'reflect.Value',
};

type TypeOf<Name> = Name extends keyof TypeNames ? TypeNames[Name] : Value;

type Parameters<List extends string> = List extends ''
  ? []
  : List extends `...${infer Name}`
    ? [rest: TypeOf<Name>[]]
    : List extends `${infer Name}, ${infer Rest}`
      ? [TypeOf<Name>, ...Parameters<Rest>]
      : [TypeOf<List>];

type Result<Name> = [TypeOf<Name>] extends [bigint] ? bigint | number : TypeOf<Name>;

/** The implementation that belongs to a signature. */
export type ImplementationOf<Signature extends string> = Signature extends ` -> ${infer Out}`
  ? (context: CallContext) => Result<Out>
  : Signature extends `${infer In} -> ${infer Out}`
    ? (context: CallContext, ...args: Parameters<In>) => Result<Out>
    : never;

/** Functions by the name templates call them. */
export type FunctionMap = ReadonlyMap<string, GoFunction>;

function goType(name: string): string {
  return Object.hasOwn(GO_TYPES, name) ? GO_TYPES[name as keyof TypeNames] : name;
}

/**
 * Declares a function. The signature lists the parameter types and the result, for example
 * `defineFunction('int, string -> string', (context, count, text) => ...)`; the last parameter may be variadic
 * (`...any`). Integers arrive as `bigint`. Throw a `GoError` to report an error to the template.
 */
export function defineFunction<const Signature extends string>(
  signature: Signature,
  implementation: ImplementationOf<Signature>,
): GoFunction {
  const [list = '', out = ''] = signature.split(' -> ');
  const names = list === '' ? [] : list.split(', ');
  const variadic = names.at(-1)?.startsWith('...') ?? false;
  const parameters = names.map((name) => goType(name.replace('...', '')));
  const result = goType(out);
  const fixed = variadic ? parameters.length - 1 : parameters.length;
  const run = implementation as (context: CallContext, ...args: unknown[]) => unknown;
  const unwrap = (value: unknown): unknown => (value instanceof GoInt ? value.value : value);
  const isInteger = INTEGERS.has(result);
  const integers = parameters.map((type) => INTEGERS.has(type));
  return new GoFunction(parameters, variadic, result, (context, args) => {
    const values = args.slice(0, fixed).map((arg, i) => (integers[i] ? unwrap(arg) : arg));
    if (variadic) values.push(integers[fixed] ? args.slice(fixed).map(unwrap) : args.slice(fixed));
    const value = run(context, ...values);
    return isInteger ? new GoInt(result as 'int', value as bigint | number) : (value as Value | Ref);
  });
}
