/** Sprig's dictionary functions. `set`, `unset` and the `merge` family change their first argument. */

import { Version } from '../../semver/index.ts';
import type { Budget, CallContext } from '../context.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import {
  ANY,
  GoError,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  isEmpty,
  kindOf,
  typeOf,
  type Value,
} from '../values.ts';
import { VersionValue } from '../version.ts';
import { assertionPanic, stringList, textOf } from './shared.ts';

const DICT = `map[string]${ANY}`;

function dict({ budget }: CallContext, items: Value[]): GoMap {
  const result = new GoMap(ANY);
  for (let i = 0; i < items.length; i += 2) {
    const value = items[i + 1];
    result.set(textOf(budget, items[i]!), value === undefined ? '' : value);
  }
  return result;
}

/** The keys in byte order; Go gives them in random order. */
function sortedKeys(budget: Budget, map: GoMap): string[] {
  budget.spend(map.size);
  return map.keys();
}

function pick(_: CallContext, map: GoMap, keys: string[]): GoMap {
  const result = new GoMap(ANY);
  for (const key of keys) {
    const value = map.get(key);
    if (value !== undefined) result.set(key, value);
  }
  return result;
}

function omit({ budget }: CallContext, map: GoMap, keys: string[]): GoMap {
  const omitted = new Set(keys);
  const kept = sortedKeys(budget, map).filter((key) => !omitted.has(key));
  return new GoMap(
    ANY,
    kept.map((key) => [key, map.get(key)!] as const),
  );
}

function dig(_: CallContext, args: Value[]): Value {
  if (args.length < 3) throw new GoError('dig needs at least three arguments');
  let current: Value = args.at(-1)!;
  if (!(current instanceof GoMap) || current.type !== DICT) assertionPanic(current, DICT);
  const keys = args
    .slice(0, -2)
    .map((key) => (typeof key === 'string' ? key : assertionPanic(key, 'string')));
  for (const key of keys) {
    if (!(current instanceof GoMap) || current.type !== DICT) assertionPanic(current, DICT);
    const next = current.get(key);
    if (next === undefined) return args.at(-2)!;
    current = next;
  }
  return current;
}

/** Stores into a map that may hold only strings; anything else fails as Go's reflection does. */
function store(target: GoMap, key: string, value: Value, type: string): void {
  if (target.elem !== ANY && target.elem !== type) {
    throw new GoError(
      `reflect.Value.SetMapIndex: value of type ${type} is not assignable to type ${target.elem}`,
    );
  }
  target.set(key, value);
}

/** Thrown by {@link mergeInto}; `merge` swallows it, `mustMerge` reports it. */
class MergeError extends GoError {}

/** `mergo.Merge`: fills what is missing or empty in `target`, or replaces it when `overwrite` is set. */
function mergeInto(budget: Budget, target: GoMap, source: GoMap, overwrite: boolean): void {
  for (const key of sortedKeys(budget, source)) {
    const value = source.get(key)!;
    if (value === null) {
      if (overwrite) store(target, key, value, source.elem);
      continue;
    }
    const existing = target.get(key);
    if (value instanceof GoSlice) {
      const kept = existing ?? new GoSlice(value.elem, []);
      const merged = overwrite || target.size === 0 ? value : kept;
      store(target, key, merged, typeOf(merged));
    } else if (existing instanceof GoMap && !existing.isNil) {
      if (value instanceof GoMap) mergeInto(budget, existing, value, overwrite);
    } else if (existing instanceof GoObject && (value instanceof GoMap || value instanceof GoObject)) {
      checkStructs(existing, value, overwrite);
    }
    const isKept = existing !== undefined && !isEmpty(existing);
    if (isKept && (value instanceof GoSlice || (value instanceof GoMap && existing instanceof GoMap)))
      continue;
    if (overwrite || !isKept) store(target, key, value, source.elem);
  }
}

/** Structs are never merged, but mergo looks at them and gives up on some combinations. */
function checkStructs(existing: GoObject, value: GoMap | GoObject, overwrite: boolean): void {
  if (kindOf(existing) === 'ptr') {
    if (kindOf(value) !== 'ptr' && !overwrite) throw new MergeError('src and dst must be of same type');
  } else if (existing.fields().some((f) => /^[A-Z]/.test(f.name)) && kindOf(value) !== 'struct') {
    throw new GoError(`reflect: call of reflect.Value.Field on ${kindOf(value)} Value`);
  }
}

function merging(overwrite: boolean, swallow: boolean) {
  return ({ budget }: CallContext, target: GoMap, sources: GoMap[]): Value => {
    let result = target;
    for (const source of sources) {
      if (result.isNil && !source.isNil) result = new GoMap(ANY);
      try {
        mergeInto(budget, result, source, overwrite);
      } catch (error) {
        if (swallow && error instanceof MergeError) return '';
        throw error;
      }
    }
    return result;
  };
}

/** `copystructure.Copy`. */
function deepCopy(budget: Budget, value: Value): Value {
  budget.spend(1);
  if (value instanceof GoSlice) {
    if (value.isNil) return value;
    return new GoSlice(
      value.elem,
      value.toArray().map((item) => deepCopy(budget, item)),
    );
  }
  if (value instanceof GoMap) {
    if (value.isNil) return value;
    return new GoMap(
      value.elem,
      value.keys().map((key) => [key, deepCopy(budget, value.get(key)!)] as const),
    );
  }
  // The copy leaves out unexported fields, and a version has no others.
  return value instanceof VersionValue ? new VersionValue(new Version(0n, 0n, 0n, '', '', '')) : value;
}

function copy({ budget }: CallContext, value: Value): Value {
  if (value === null) throw new GoError('reflect: call of reflect.Value.Type on zero Value');
  return value instanceof GoNil ? value : deepCopy(budget, value);
}

/** The dictionary functions by name. */
export const DICTS: FunctionMap = new Map([
  ['dict', defineFunction('...any -> dict', dict)],
  ['get', defineFunction('dict, string -> any', (_, map, key) => map.get(key) ?? (map.has(key) ? null : ''))],
  [
    'set',
    defineFunction('dict, string, any -> dict', (_, map, key, value) => {
      map.set(key, value);
      return map;
    }),
  ],
  [
    'unset',
    defineFunction('dict, string -> dict', (_, map, key) => {
      map.delete(key);
      return map;
    }),
  ],
  ['hasKey', defineFunction('dict, string -> bool', (_, map, key) => map.has(key))],
  [
    'pluck',
    defineFunction('string, ...dict -> list', (_, key, maps) =>
      GoSlice.decoded(maps.filter((map) => map.has(key)).map((map) => map.get(key)!)),
    ),
  ],
  [
    'keys',
    defineFunction('...dict -> strings', ({ budget }, maps) =>
      stringList(maps.flatMap((map) => sortedKeys(budget, map))),
    ),
  ],
  ['pick', defineFunction('dict, ...string -> dict', pick)],
  ['omit', defineFunction('dict, ...string -> dict', omit)],
  [
    'values',
    defineFunction('dict -> list', ({ budget }, map) =>
      GoSlice.decoded(sortedKeys(budget, map).map((key) => map.get(key)!)),
    ),
  ],
  ['dig', defineFunction('...any -> any', dig)],
  ['merge', defineFunction('dict, ...dict -> any', merging(false, true))],
  ['mustMerge', defineFunction('dict, ...dict -> any', merging(false, false))],
  ['mergeOverwrite', defineFunction('dict, ...dict -> any', merging(true, true))],
  ['mustMergeOverwrite', defineFunction('dict, ...dict -> any', merging(true, false))],
  ['deepCopy', defineFunction('any -> any', copy)],
  ['mustDeepCopy', defineFunction('any -> any', copy)],
]);
