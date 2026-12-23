/** Sprig's list functions. Each returns a new list; the `must` variants fail with the same messages. */

import type { Budget, CallContext } from '../context.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { compareText } from '../text.ts';
import { ANY, deepEqual, GoError, GoSlice, grownCapacity, isEmpty, type Value } from '../values.ts';
import { toInt } from './cast.ts';
import { requireKind, requireList, stringList, stringsOf, textOf } from './shared.ts';

const TOO_LONG = 'runtime error: makeslice: len out of range';
const LIST_OF_LISTS = `[]${ANY}`;

/** The untyped list `rest` and others return for an empty list. */
function nilList(): GoSlice {
  return new GoSlice(ANY, null);
}

function isAmong(budget: Budget, list: readonly Value[], wanted: Value): boolean {
  return list.some((item) => deepEqual(wanted, item, (steps) => budget.spend(steps)));
}

function push({ budget }: CallContext, list: Value, value: Value): GoSlice {
  const items = requireList(budget, list, 'Cannot push on type').toArray();
  items.push(value);
  return new GoSlice(ANY, items, grownCapacity(items.length - 1, items.length));
}

function prepend({ budget }: CallContext, list: Value, value: Value): GoSlice {
  const items = [value, ...requireList(budget, list, 'Cannot prepend on type').toArray()];
  return new GoSlice(ANY, items, grownCapacity(1, items.length));
}

function chunk({ budget }: CallContext, sizeArgument: bigint, list: Value): GoSlice {
  const source = requireList(budget, list, 'Cannot chunk type');
  const size = Number(sizeArgument);
  const { length } = source;
  // Go computes the number of chunks in floating point and converts the infinity to a negative number.
  const count = size === 0 ? -1 : Math.floor((length - 1) / size) + 1;
  if (count < 0) throw new GoError(TOO_LONG);
  budget.spend(count);
  const chunks: GoSlice[] = [];
  for (let i = 0; i < count; i++) {
    const wanted = i === count - 1 ? length % size || size : size;
    if (wanted < 0) throw new GoError(TOO_LONG);
    chunks.push(new GoSlice(ANY, source.slice(i * size, i * size + wanted).toArray()));
  }
  return new GoSlice(LIST_OF_LISTS, chunks);
}

function first({ budget }: CallContext, list: Value): Value {
  const items = requireList(budget, list, 'Cannot find first on type');
  return items.length === 0 ? null : items.at(0);
}

function last({ budget }: CallContext, list: Value): Value {
  const items = requireList(budget, list, 'Cannot find last on type');
  return items.length === 0 ? null : items.at(items.length - 1);
}

function rest({ budget }: CallContext, list: Value): GoSlice {
  const items = requireList(budget, list, 'Cannot find rest on type').toArray();
  return items.length === 0 ? nilList() : new GoSlice(ANY, items.slice(1));
}

function initial({ budget }: CallContext, list: Value): GoSlice {
  const items = requireList(budget, list, 'Cannot find initial on type').toArray();
  return items.length === 0 ? nilList() : new GoSlice(ANY, items.slice(0, -1));
}

function reverse({ budget }: CallContext, list: Value): GoSlice {
  return new GoSlice(ANY, requireList(budget, list, 'Cannot find reverse on type').toArray().reverse());
}

function compact({ budget }: CallContext, list: Value): GoSlice {
  const items = requireList(budget, list, 'Cannot compact on type').toArray();
  return GoSlice.decoded(items.filter((item) => !isEmpty(item)));
}

function uniq({ budget }: CallContext, list: Value): GoSlice {
  const items: Value[] = [];
  for (const item of requireList(budget, list, 'Cannot find uniq on type').toArray()) {
    if (!isAmong(budget, items, item)) items.push(item);
  }
  return GoSlice.decoded(items);
}

function without({ budget }: CallContext, list: Value, omitted: Value[]): GoSlice {
  const items = requireList(budget, list, 'Cannot find without on type').toArray();
  return GoSlice.decoded(items.filter((item) => !isAmong(budget, omitted, item)));
}

function has({ budget }: CallContext, wanted: Value, list: Value): boolean {
  if (list === null) return false;
  return isAmong(budget, requireList(budget, list, 'Cannot find has on type').toArray(), wanted);
}

function slice(_: CallContext, list: Value, bounds: Value[]): Value {
  const kind = requireKind(list);
  if (!(list instanceof GoSlice)) throw new GoError(`list should be type of slice or array but ${kind}`);
  if (list.length === 0) return null;
  const start = bounds.length > 0 ? toInt(bounds[0]!) : 0n;
  const end = bounds.length > 1 ? toInt(bounds[1]!) : BigInt(list.length);
  if (start < 0n || start > end || end > BigInt(list.capacity)) {
    throw new GoError('reflect.Value.Slice: slice index out of bounds');
  }
  return list.slice(Number(start), Number(end));
}

function concat({ budget }: CallContext, lists: Value[]): GoSlice {
  const items: Value[] = [];
  let capacity = 0;
  for (const list of lists) {
    const kind = requireKind(list);
    if (!(list instanceof GoSlice)) throw new GoError(`Cannot concat type ${kind} as list`);
    budget.spend(list.length);
    for (let i = 0; i < list.length; i++) {
      items.push(list.at(i));
      capacity = grownCapacity(capacity, items.length);
    }
  }
  return items.length === 0 ? nilList() : new GoSlice(ANY, items, capacity);
}

function sortAlpha({ budget }: CallContext, list: Value): GoSlice {
  if (list instanceof GoSlice) return stringList(stringsOf(budget, list).sort(compareText));
  return stringList([textOf(budget, list)]);
}

const list = defineFunction('...any -> list', (_, items) => new GoSlice(ANY, items));

const FUNCTIONS = {
  append: defineFunction('any, any -> list', push),
  push: defineFunction('any, any -> list', push),
  prepend: defineFunction('any, any -> list', prepend),
  first: defineFunction('any -> any', first),
  rest: defineFunction('any -> list', rest),
  last: defineFunction('any -> any', last),
  initial: defineFunction('any -> list', initial),
  reverse: defineFunction('any -> list', reverse),
  uniq: defineFunction('any -> list', uniq),
  without: defineFunction('any, ...any -> list', without),
  has: defineFunction('any, any -> bool', has),
  slice: defineFunction('any, ...any -> any', slice),
  chunk: defineFunction('int, any -> lists', chunk),
  compact: defineFunction('any -> list', compact),
};

/** The list functions by name. */
export const LISTS: FunctionMap = new Map([
  ['list', list],
  ['tuple', list],
  ...Object.entries(FUNCTIONS),
  ...Object.entries(FUNCTIONS).map(
    ([name, fn]) => [`must${name[0]!.toUpperCase()}${name.slice(1)}`, fn] as const,
  ),
  ['concat', defineFunction('...any -> any', concat)],
  ['sortAlpha', defineFunction('any -> strings', sortAlpha)],
]);
