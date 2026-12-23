/** What the fixtures record about an expression, computed with our implementation. */
import { readFileSync } from 'node:fs';
import { Budget } from '../../src/expr/budget.ts';
import { check } from '../../src/expr/checker.ts';
import { compileTree } from '../../src/expr/evaluator.ts';
import { compileExpr, DURATIONS, ExprError, GoTime, LAYOUTS } from '../../src/expr/index.ts';
import { optimize } from '../../src/expr/optimizer.ts';
import { parse } from '../../src/expr/parser.ts';
import {
  entriesOf,
  formatValue,
  fromHost,
  GoSlice,
  isFunction,
  isMap,
  isNullish,
  itemsOf,
  typeName,
} from '../../src/expr/values.ts';

const FIXTURES = new URL('../fixtures/expr/', import.meta.url);

/** Writes a value with its Go type, like the function of the same name in `oracle/main.go`. */
export function describeValue(value: unknown): string {
  if (isNullish(value)) return 'nil';
  if (typeof value === 'string') return JSON.stringify(value).replace(/[\u007f\u2028\u2029]/g, escapeLikeGo);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof GoTime) return `time.Time(${value.String()})`;
  if (isFunction(value)) return 'func';
  const type = typeName(value);
  const items = itemsOf(value);
  if (value instanceof GoSlice && value.isNil) return `${type}(nil)`;
  if (items !== undefined) {
    return `${type.replace(/^\[\]interface {}/, '')}[${items.map(describeValue).join(', ')}]`;
  }
  if (isMap(value)) {
    const parts = entriesOf(value).map(([key, item]) => `${describeValue(key)}: ${describeValue(item)}`);
    return `${type.replace(/^map\[string\]interface {}/, '')}{${parts.sort(compareBytes).join(', ')}}`;
  }
  return type === 'int' ? String(value) : `${type}(${formatValue(value)})`;
}

const escapeLikeGo = (c: string): string => (c === '\u007f' ? c : `\\u${c.charCodeAt(0).toString(16)}`);
const compareBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

const call =
  (name: string) =>
  (...args: unknown[]): string =>
    `${name}(${args.map((arg) => formatValue(fromHost(arg))).join(', ')})`;

/** The functions that `oracle/main.go` defines. */
const FUNCTIONS: Record<string, unknown> = {
  ...Object.fromEntries(['add', 'div', 'half', 'score', 'greet', 'fn'].map((name) => [name, call(name)])),
  fail: () => {
    throw new Error('failed on purpose');
  },
  time: {
    Now: () => new GoTime(1_710_073_845, 123_456_789),
    Parse: (text: unknown) => {
      if (typeof text === 'string') return GoTime.parse(LAYOUTS.RFC3339, text);
      throw new Error(
        `interface conversion: interface {} is ${typeName(fromHost(text)).replace('<nil>', 'nil')}, not string`,
      );
    },
    Second: DURATIONS.Second,
    Minute: DURATIONS.Minute,
    Hour: DURATIONS.Hour,
    RFC822: LAYOUTS.RFC822,
    RFC1123: LAYOUTS.RFC1123,
    RFC3339: LAYOUTS.RFC3339,
    Kitchen: LAYOUTS.Kitchen,
  },
};

type Reviver = (key: string, value: unknown, context: { source?: string }) => unknown;

/** Integers that a number cannot hold become `bigint`s, as Argo CD's own decoder does it. */
function parseWithBigInts(text: string): unknown {
  const revive: Reviver = (_key, value, { source }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(source ?? '')
      ? BigInt(source as string)
      : value;
  return JSON.parse(text, revive as (key: string, value: unknown) => unknown);
}

export type Environment = Record<string, unknown>;

export function loadEnvs(): Record<string, Environment> {
  const envs = parseWithBigInts(readFileSync(new URL('envs.json', FIXTURES), 'utf8')) as Record<
    string,
    Environment
  >;
  for (const env of Object.values(envs)) if (env.functions === true) Object.assign(env, FUNCTIONS);
  return envs;
}

/**
 * An environment, an expression, its result with `expr.Compile` and `expr.Run`, and its result with `expr.Eval` if
 * that is different.
 */
export type Row = [env: string, source: string, compiled: Outcome, evaluated?: Outcome];
export type Outcome = string | { error: string };

/** One of the fixture files. */
export function loadRows(name: string): Row[] {
  const text = readFileSync(new URL(name, FIXTURES), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Row);
}

/** Runs an expression and describes the result, with types that the public API does not show. */
export function outcome(source: string, env: Environment, isEval: boolean): Outcome {
  try {
    compileExpr(source, { optimize: !isEval }).evaluate(env);
  } catch (error) {
    if (error instanceof ExprError) return { error: error.message };
    throw error;
  }
  let tree = parse(source, 10_000);
  if (!isEval) {
    check(tree);
    tree = optimize(tree);
  }
  const { evaluate, variableCount } = compileTree(tree);
  const variables = new Array(variableCount).fill(null);
  const frame = { env, budget: new Budget(), now: () => new Date(), variables, scope: undefined, at: 0 };
  return describeValue(evaluate(frame));
}
