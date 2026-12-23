/** The built-in functions that take plain values. Those with a predicate are part of the evaluator. */
import { decodeUtf8, trimEnd, trimStart } from '../jq/go-strings.ts';
import { parseJson } from '../jq/json.ts';
import { round } from '../jq/math.ts';
import { countCodePoints } from '../jq/paths.ts';
import type { Budget } from './budget.ts';
import { Failure, panic } from './errors.ts';
import { encodeJson } from './json.ts';
import { asString, compareInts, equal, fetch, get, less, more, sliceType, toInt } from './operators.ts';
import {
  decodeBase64,
  parseFloat64,
  splitForReplace,
  splitText,
  toLower,
  toUpper,
  trimCharacters,
} from './strings.ts';
import { GoDuration, GoLocation, GoTime, LAYOUTS } from './time.ts';
import {
  byteOffset,
  entriesOf,
  float,
  formatValue,
  GoMap,
  GoNumber,
  GoSlice,
  type Int,
  int,
  isMap,
  isNullish,
  itemsOf,
  kindName,
  sizeOf,
  toFloat,
  toInteger,
  truncate,
  typeName,
} from './values.ts';

/** What the built-in functions need to know about the evaluation. */
export interface BuiltinContext {
  readonly budget: Budget;
  readonly now: () => Date;
}

export type Builtin = (args: readonly unknown[], context: BuiltinContext) => unknown;

const ANYS = '[]interface {}';

/** An argument that Go would read from a slice. */
const argument = (args: readonly unknown[], index: number): unknown =>
  index < args.length
    ? args[index]
    : panic(`runtime error: index out of range [${index}] with length ${args.length}`);

const text = (args: readonly unknown[], index: number): string => asString(argument(args, index));

/** Functions of one argument ignore how many they get. */
const unary =
  (compute: (value: unknown, context: BuiltinContext) => unknown): Builtin =>
  (args, context) =>
    args.length === 0 ? panic('stack underflow') : compute(args.at(-1), context);

const expectCount = (args: readonly unknown[], count: number, suffix = ''): void => {
  if (args.length !== count) {
    panic(`invalid number of arguments${suffix} (expected ${count}, got ${args.length})`);
  }
};

/** The items of the only argument, which must be an array. */
function onlyArray(args: readonly unknown[], verb: string): readonly unknown[] {
  expectCount(args, 1);
  return itemsOf(args[0]) ?? panic(`cannot ${verb} ${kindName(args[0])}`);
}

function onlyMap(
  args: readonly unknown[],
  message: string,
  budget: Budget,
): [key: unknown, value: unknown][] {
  expectCount(args, 1);
  const [value] = args;
  const entries = isMap(value) ? entriesOf(value) : panic(message.replace('%', kindName(value)));
  budget.step(entries.length);
  return entries;
}

/** Turns an exception of a helper into a failure of the expression. */
function attempt<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof Failure || !(error instanceof Error)) throw error;
    return panic(error.message);
  }
}

// Conversion.

function length(value: unknown, { budget }: BuiltinContext): number {
  if (typeof value === 'string') return countCodePoints(value);
  if (isMap(value)) {
    const size = sizeOf(value);
    budget.stepText(size);
    return size;
  }
  return itemsOf(value)?.length ?? panic(`invalid argument for len (type ${typeName(value)})`);
}

function describeType(value: unknown): string {
  if (isNullish(value)) return 'nil';
  const type = typeName(value).replace('*', '');
  if (type.startsWith('time.')) return type;
  const kind = kindName(value);
  switch (kind) {
    case 'int64':
      return 'int';
    case 'uint8':
      return 'uint';
    case 'float64':
      return 'float';
    case 'slice':
      return 'array';
    default:
      return kind;
  }
}

const ATOI = /^[+-]?\d+$/;

function toInteger64(value: unknown): Int {
  if (typeof value === 'string') {
    const isShort = value.length < 1000;
    const number = isShort && ATOI.test(value) ? BigInt(value.replace(/^\+/, '')) : 2n ** 64n;
    if (BigInt.asIntN(64, number) !== number) return panic(`invalid operation: int(${value})`);
    return int(number);
  }
  const whole = toInteger(value);
  if (whole !== undefined) return whole;
  const number = toFloat(value);
  if (number !== undefined) return truncate(number);
  if (value instanceof GoDuration) return int(value.nanoseconds);
  if (value instanceof GoNumber) return value.value;
  if (isNullish(value)) return panic('reflect: call of reflect.Value.Type on zero Value');
  return panic(`invalid operation: int(${typeName(value)})`);
}

function toFloat64(value: unknown): unknown {
  if (typeof value === 'string') {
    return float(parseFloat64(value) ?? panic(`invalid operation: float(${value})`));
  }
  return float(toFloat(value) ?? panic(`invalid operation: float(${typeName(value)})`));
}

// Numbers.

function absolute(value: unknown): unknown {
  const whole = toInteger(value);
  if (whole !== undefined) {
    const positive = int(whole < 0 ? -whole : whole);
    return value instanceof GoNumber && value.type !== 'float64'
      ? new GoNumber(value.type, positive)
      : positive;
  }
  const number = toFloat(value);
  return number === undefined
    ? panic(`invalid argument for abs (type ${typeName(value)})`)
    : float(number < 0 ? -number : number);
}

const rounding = (name: string, compute: (x: number) => number): Builtin =>
  unary((value) =>
    float(compute(toFloat(value) ?? panic(`invalid argument for ${name} (type ${typeName(value)})`))),
  );

const MAX_DEPTH = 10_000;

function checkDepth(depth: number): void {
  if (depth > MAX_DEPTH) panic('recursion depth exceeded');
}

/** The value of anything whose kind is a number, which includes durations and months. */
function numberOfKind(value: unknown): number | undefined {
  if (value instanceof GoDuration) return Number(value.nanoseconds);
  return value instanceof GoNumber ? Number(value.value) : toFloat(value);
}

/** The largest value for which `isBetter(best, value)` never holds afterwards; arrays are searched too. */
function extreme(
  name: string,
  isBetter: (best: unknown, value: unknown) => boolean,
  args: readonly unknown[],
  budget: Budget,
  depth = 0,
): unknown {
  checkDepth(depth);
  let best: unknown;
  const offer = (value: unknown): void => {
    if (!isNullish(value) && (isNullish(best) || isBetter(best, value))) best = value;
  };
  const wrong = (value: unknown): never => panic(`invalid argument for ${name} (type ${typeName(value)})`);
  for (const arg of args) {
    const items = itemsOf(arg);
    if (items === undefined) {
      if (numberOfKind(arg) !== undefined) offer(arg);
      else if (args.length === 1) return arg;
      else wrong(arg);
      continue;
    }
    budget.step(items.length);
    const isTyped = typeName(arg) !== ANYS;
    for (const item of items) {
      if (toFloat(item) !== undefined) {
        offer(item);
      } else if (itemsOf(item) !== undefined) {
        const nested = extreme(name, isBetter, [item], budget, depth + 1);
        if (isTyped && toFloat(nested) === undefined) wrong(nested);
        offer(nested);
      } else {
        wrong(item);
      }
    }
  }
  return best ?? null;
}

/** All numbers in the arguments and in arrays among them. */
function collectNumbers(
  name: string,
  args: readonly unknown[],
  budget: Budget,
  numbers: number[] = [],
  depth = 0,
): number[] {
  checkDepth(depth);
  budget.step(args.length);
  for (const arg of args) {
    const items = itemsOf(arg);
    if (items === undefined) {
      numbers.push(numberOfKind(arg) ?? panic(`invalid argument for ${name} (type ${typeName(arg)})`));
    } else {
      collectNumbers(name, items, budget, numbers, depth + 1);
    }
  }
  return numbers;
}

function median(args: readonly unknown[], { budget }: BuiltinContext): unknown {
  const numbers = collectNumbers('median', args, budget);
  // Go puts NaN first.
  numbers.sort((x, y) => (Number.isNaN(x) ? -1 : Number.isNaN(y) ? 1 : x - y));
  const middle = numbers.length >> 1;
  const upper = numbers[middle] ?? 0;
  return float(numbers.length % 2 === 1 ? upper : ((numbers[middle - 1] ?? 0) + upper) / 2);
}

function mean(args: readonly unknown[], { budget }: BuiltinContext): unknown {
  const { sum, count } = sumUp(args, budget);
  return float(count === 0 ? 0 : sum / count);
}

/** Adds nested arrays up on their own first, because the order of additions decides how a sum is rounded. */
function sumUp(args: readonly unknown[], budget: Budget, depth = 0): { sum: number; count: number } {
  checkDepth(depth);
  let sum = 0;
  let count = 0;
  for (const item of args.flatMap((arg) => itemsOf(arg) ?? [arg])) {
    budget.step(1);
    if (itemsOf(item) === undefined) {
      sum += numberOfKind(item) ?? panic(`invalid argument for mean (type ${typeName(item)})`);
      count++;
    } else {
      const part = sumUp([item], budget, depth + 1);
      sum += part.sum;
      count += part.count;
    }
  }
  return { sum, count };
}

/** An integer of a bit operation. */
function bitOperand(value: unknown, name: string): bigint {
  const whole = toInteger(value);
  return whole === undefined
    ? panic(`cannot use ${typeName(value)} as argument (type int) to call ${name}`)
    : BigInt(whole);
}

const bitwise =
  (name: string, compute: (x: bigint, y: bigint) => bigint): Builtin =>
  (args) => {
    expectCount(args, 2, ` for ${name}`);
    const [x, y] = args.map((arg) => bitOperand(arg, name)) as [bigint, bigint];
    return int(compute(x, y));
  };

/** Shifts by 64 or more leave nothing, whatever the number. */
const shift = (name: string, compute: (x: bigint, count: bigint) => bigint): Builtin =>
  bitwise(name, (x, y) =>
    y < 0n
      ? panic(`invalid operation: negative shift count ${y} (type int)`)
      : compute(x, compareInts(y, 64) > 0 ? 64n : y),
  );

// Strings.

const strings = (items: string[], isNil = false): GoSlice => new GoSlice('[]string', items, isNil);

function trim(args: readonly unknown[]): string {
  if (args.length === 1) return trimEnd(trimStart(text(args, 0)));
  if (args.length === 2) return trimCharacters(text(args, 0), text(args, 1));
  return panic(`invalid number of arguments for trim (expected 1 or 2, got ${args.length})`);
}

function trimAffix(args: readonly unknown[], isPrefix: boolean): string {
  const affix = args.length === 2 ? text(args, 1) : ' ';
  const value = text(args, 0);
  if (isPrefix) return value.startsWith(affix) ? value.slice(affix.length) : value;
  return value.endsWith(affix) ? value.slice(0, value.length - affix.length) : value;
}

const split =
  (name: string, keepsSeparator: boolean): Builtin =>
  (args, { budget }) => {
    if (args.length !== 2 && args.length !== 3) {
      panic(`invalid number of arguments for ${name} (expected 2 or 3, got ${args.length})`);
    }
    const value = text(args, 0);
    const separator = text(args, 1);
    const limit = args.length === 3 ? Number(toInt(args[2])) : -1;
    budget.step(value.length);
    return strings(splitText(value, separator, limit, keepsSeparator), limit === 0);
  };

function replace(args: readonly unknown[], { budget }: BuiltinContext): string {
  if (args.length !== 3 && args.length !== 4) {
    panic(`invalid number of arguments for replace (expected 3 or 4, got ${args.length})`);
  }
  const [value, old, replacement] = [text(args, 0), text(args, 1), text(args, 2)];
  const limit = args.length === 4 ? Number(toInt(args[3])) : -1;
  budget.step(value.length);
  const parts = splitForReplace(value, old, limit);
  budget.stepText(value.length + parts.length * replacement.length);
  return parts.join(replacement);
}

function repeat(args: readonly unknown[], { budget }: BuiltinContext): string {
  const value = text(args, 0);
  const count = toInt(argument(args, 1));
  if (compareInts(count, 0) < 0) {
    panic(`invalid argument for repeat (expected positive integer, got ${count})`);
  }
  if (compareInts(count, 1e6) > 0) throw new Failure('budget', 'memory budget exceeded');
  budget.allocate(Buffer.byteLength(value) * Number(count));
  return value.repeat(Number(count));
}

function join(args: readonly unknown[], { budget }: BuiltinContext): string {
  const glue = args.length === 2 ? text(args, 1) : '';
  const list = argument(args, 0);
  const type = typeName(list);
  const items = itemsOf(list);
  if (items === undefined || (type !== '[]string' && type !== ANYS)) {
    return panic(`invalid argument for join (type ${isNullish(list) ? '%!s(<nil>)' : type})`);
  }
  let size = items.length * glue.length;
  for (const item of items) size += asString(item).length;
  budget.stepText(size);
  budget.step(items.length);
  return items.join(glue);
}

/** Go counts positions in bytes. */
const search =
  (find: (value: string, wanted: string) => number): Builtin =>
  (args) => {
    const value = text(args, 0);
    return byteOffset(value, find(value, text(args, 1)));
  };

const affix =
  (check: (value: string, affix: string) => boolean): Builtin =>
  (args) =>
    check(text(args, 0), text(args, 1));

function fromJson(args: readonly unknown[], { budget }: BuiltinContext): unknown {
  const source = text(args, 0);
  const meter = { step: (units: number) => budget.step(units), allocate: () => {} };
  const result = parseJson(source, meter, (spelling) => {
    const value = Number(spelling);
    if (Number.isFinite(value)) return float(value);
    return panic(`json: cannot unmarshal number ${spelling} into Go value of type float64`);
  });
  if ('value' in result) return result.value;
  return panic(/EOF$/.test(result.message) ? 'unexpected end of JSON input' : result.message);
}

// Time.

function now(args: readonly unknown[], context: BuiltinContext): GoTime {
  const [zone] = args;
  if (args.length === 0) return GoTime.fromDate(context.now(), GoLocation.Local);
  if (args.length === 1 && zone instanceof GoLocation) return GoTime.fromDate(context.now(), zone);
  return panic(`invalid number of arguments (expected 0, got ${args.length})`);
}

const DATE_LAYOUTS = [
  '2006-01-02',
  '15:04:05',
  '2006-01-02 15:04:05',
  LAYOUTS.RFC3339,
  LAYOUTS.RFC822,
  LAYOUTS.RFC850,
  LAYOUTS.RFC1123,
];

function date(args: readonly unknown[]): GoTime {
  const first = argument(args, 0);
  const zone = first instanceof GoLocation ? first : undefined;
  const rest = zone === undefined ? args : args.slice(1);
  const value = text(rest, 0);
  return attempt(() => {
    if (rest.length === 2) return GoTime.parse(text(rest, 1), value, zone);
    if (rest.length === 3) {
      const layout = text(rest, 1);
      return GoTime.parse(layout, value, GoLocation.load(text(rest, 2)));
    }
    for (const layout of DATE_LAYOUTS) {
      const time = tryParse(layout, value, zone);
      if (time !== undefined) return time;
    }
    return panic(`invalid date ${value}`);
  });
}

function tryParse(layout: string, value: string, zone: GoLocation | undefined): GoTime | undefined {
  try {
    return GoTime.parse(layout, value, zone);
  } catch {
    return undefined;
  }
}

// Arrays and maps.

/** The first or last element, or nil for anything that has none. */
const end =
  (index: number): Builtin =>
  (args) => {
    try {
      return fetch(argument(args, 0), index);
    } catch (error) {
      if (error instanceof Failure && error.reason === 'runtime') return null;
      throw error;
    }
  };

function take(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  expectCount(args, 2);
  const [from, count] = args;
  const items = itemsOf(from) ?? panic(`cannot take from ${kindName(from)}`);
  const kind = kindName(count);
  if (kind !== 'int' && kind !== 'int64') panic(`cannot take ${kind} elements`);
  if (typeName(from).startsWith('[2]')) panic('reflect.Value.Slice: slice of unaddressable array');
  const limit = Math.min(numberOfKind(count) as number, items.length);
  if (limit < 0) panic('reflect.Value.Slice: slice index out of bounds');
  budget.step(limit);
  return new GoSlice(sliceType(from), items.slice(0, limit), from instanceof GoSlice && from.isNil);
}

const anys = (items: readonly unknown[], isNil = false): GoSlice => new GoSlice(ANYS, items, isNil);

function toPairs(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  const pairs = onlyMap(args, 'cannot transform % to pairs', budget).map(
    (entry) => new GoSlice('[2]interface {}', entry),
  );
  return new GoSlice('[][2]interface {}', pairs);
}

function fromPairs(args: readonly unknown[], { budget }: BuiltinContext): GoMap {
  expectCount(args, 1);
  const pairs = itemsOf(args[0]) ?? panic(`cannot transform ${formatValue(args[0], budget)} from pairs`);
  budget.step(pairs.length);
  const map = new GoMap('map[interface {}]interface {}');
  for (const pair of pairs) {
    const items = itemsOf(pair) ?? panic(`invalid pair ${formatValue(pair, budget)}`);
    if (items.length !== 2) panic(`invalid pair length ${formatValue(pair, budget)}`);
    map.set(items[0], items[1]);
  }
  return map;
}

function reverse(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  const items = onlyArray(args, 'reverse');
  budget.allocate(items.length);
  return anys(items.toReversed());
}

function uniq(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  const unique: unknown[] = [];
  for (const item of onlyArray(args, 'uniq')) {
    if (!unique.some((known) => equal(item, known, budget))) unique.push(item);
  }
  return anys(unique);
}

function concat(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  if (args.length === 0) panic('invalid number of arguments (expected at least 1, got 0)');
  const lists = args.map((arg) => itemsOf(arg) ?? panic(`cannot concat ${kindName(arg)}`));
  budget.allocate(lists.reduce((size, { length }) => size + length, 0));
  const items = lists.flat();
  return anys(items, items.length === 0);
}

function flatten(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  const flat: unknown[] = [];
  const visit = (items: readonly unknown[], depth: number): void => {
    checkDepth(depth);
    budget.step(items.length);
    for (const item of items) {
      const nested = itemsOf(item);
      if (nested === undefined) flat.push(item);
      else visit(nested, depth + 1);
    }
  };
  visit(onlyArray(args, 'flatten'), 0);
  budget.allocate(flat.length);
  return anys(flat);
}

/**
 * Sorts by what `keyOf` gives, like Go's `sort.Sort`, except that equal elements always keep their order.
 * Up to 12 elements Go compares and moves them exactly like this.
 */
export function sorted<T>(
  items: readonly T[],
  keyOf: (item: T) => unknown,
  direction: 'asc' | 'desc',
  budget: Budget,
): T[] {
  const isLess = (a: T, b: T): boolean => {
    const [x, y] = [keyOf(a), keyOf(b)];
    budget.stepValue(x);
    return direction === 'desc' ? less(y, x) : less(x, y);
  };
  const result = [...items];
  if (result.length > 12) {
    budget.step(result.length * 4);
    return result.sort((a, b) => (isLess(a, b) ? -1 : isLess(b, a) ? 1 : 0));
  }
  for (let i = 1; i < result.length; i++) {
    for (let j = i; j > 0 && isLess(result[j] as T, result[j - 1] as T); j--) {
      [result[j], result[j - 1]] = [result[j - 1] as T, result[j] as T];
    }
  }
  return result;
}

function sort(args: readonly unknown[], { budget }: BuiltinContext): GoSlice {
  if (args.length !== 1 && args.length !== 2) {
    panic(`invalid number of arguments (expected 1 or 2, got ${args.length})`);
  }
  const [list, direction = 'asc'] = args;
  if (args.length === 2 && typeof args[1] !== 'string') {
    panic(`sort order argument must be a string (got ${typeName(args[1])})`);
  }
  if (direction !== 'asc' && direction !== 'desc') {
    panic(`invalid order ${formatValue(direction)}, expected asc or desc`);
  }
  const isSortable = [ANYS, '[]int', '[]string'].includes(typeName(list));
  const items = isSortable ? (itemsOf(list) ?? []) : [];
  budget.allocate(items.length);
  return anys(
    sorted(items, (item) => item, direction, budget),
    !isSortable,
  );
}

const BUILTINS = new Map<string, Builtin>([
  ['len', unary(length)],
  ['type', unary(describeType)],
  ['abs', unary(absolute)],
  ['ceil', rounding('ceil', Math.ceil)],
  ['floor', rounding('floor', Math.floor)],
  ['round', rounding('round', round)],
  ['int', unary(toInteger64)],
  ['float', unary(toFloat64)],
  ['string', unary((value, { budget }) => formatValue(value, budget))],
  ['trim', trim],
  ['trimPrefix', (args) => trimAffix(args, true)],
  ['trimSuffix', (args) => trimAffix(args, false)],
  ['upper', unary((value) => toUpper(asString(value)))],
  ['lower', unary((value) => toLower(asString(value)))],
  ['split', split('split', false)],
  ['splitAfter', split('splitAfter', true)],
  ['replace', replace],
  ['repeat', repeat],
  ['join', join],
  ['indexOf', search((value, wanted) => value.indexOf(wanted))],
  ['lastIndexOf', search((value, wanted) => value.lastIndexOf(wanted))],
  ['hasPrefix', affix((value, prefix) => value.startsWith(prefix))],
  ['hasSuffix', affix((value, suffix) => value.endsWith(suffix))],
  ['max', (args, { budget }) => extreme('max', less, args, budget)],
  ['min', (args, { budget }) => extreme('min', more, args, budget)],
  ['mean', mean],
  ['median', median],
  ['toJSON', (args, { budget }) => attempt(() => encodeJson(argument(args, 0), budget))],
  ['fromJSON', fromJson],
  ['toBase64', (args) => Buffer.from(text(args, 0)).toString('base64')],
  ['fromBase64', (args) => decodeUtf8(attempt(() => decodeBase64(text(args, 0))))],
  ['now', now],
  ['duration', (args) => attempt(() => GoDuration.parse(text(args, 0)))],
  ['date', date],
  ['timezone', (args) => attempt(() => GoLocation.load(text(args, 0)))],
  ['first', end(0)],
  ['last', end(-1)],
  [
    'get',
    (args) =>
      args.length < 2
        ? panic(`invalid number of arguments (expected 2, got ${args.length})`)
        : get(args[0], args[1]),
  ],
  ['take', take],
  ['keys', (args, { budget }) => anys(onlyMap(args, 'cannot get keys from %', budget).map(([key]) => key))],
  [
    'values',
    (args, { budget }) => anys(onlyMap(args, 'cannot get values from %', budget).map(([, value]) => value)),
  ],
  ['toPairs', toPairs],
  ['fromPairs', fromPairs],
  ['reverse', reverse],
  ['uniq', uniq],
  ['concat', concat],
  ['flatten', flatten],
  ['sort', sort],
  ['bitand', bitwise('bitand', (x, y) => x & y)],
  ['bitor', bitwise('bitor', (x, y) => x | y)],
  ['bitxor', bitwise('bitxor', (x, y) => x ^ y)],
  ['bitnand', bitwise('bitnand', (x, y) => x & ~y)],
  ['bitshl', shift('bitshl', (x, count) => x << count)],
  ['bitshr', shift('bitshr', (x, count) => x >> count)],
  ['bitushr', shift('bitushr', (x, count) => BigInt.asUintN(64, x) >> count)],
  [
    'bitnot',
    (args) => {
      expectCount(args, 1, ' for bitnot');
      return int(~bitOperand(args[0], 'bitnot'));
    },
  ],
]);

export const builtinOf = (name: string): Builtin => BUILTINS.get(name) as Builtin;
