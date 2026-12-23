/** Reading, setting and deleting values by path. Inputs are never changed; see {@link Allocator}. */
import type { Budget } from './budget.ts';
import { Fault, faults } from './fault.ts';
import { compare, getKey, isNumber, isObject, type JqObject, plain, setKey, toInt } from './values.ts';

/** Largest index that an assignment may create. */
const MAX_INDEX = 0x20000000;

/** Takes the place of deleted values until all paths have been applied. */
const DELETED = Symbol('deleted');

/**
 * Remembers the objects and arrays that a series of updates created. Only those may be changed in place;
 * everything else is copied first.
 */
export class Allocator {
  private readonly owned = new Set<object>();

  owns(value: object | null): boolean {
    return value !== null && this.owned.has(value);
  }

  take<T extends object>(value: T): T {
    this.owned.add(value);
    return value;
  }
}

/** Resolves an index as `.[i]` does: from the end when negative, and limited to the given range. */
function clampIndex(index: number, minimum: number, length: number): number {
  const i = index < 0 ? index + length : index;
  return i < minimum ? minimum : Math.min(i, length);
}

const toIntCeil = (value: unknown): number | undefined => {
  const number = plain(value);
  return toInt(typeof number === 'number' ? Math.ceil(number) : number);
};

/** The number of code points in a string. */
export function countCodePoints(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        count--;
        i++;
      }
    }
  }
  return count;
}

/** Resolves the bounds of a slice over `length` elements, or returns the bound that is not a number. */
function sliceBounds(start: unknown, end: unknown, length: number): [number, number] | { invalid: unknown } {
  let from = 0;
  let to = length;
  if (start !== null) {
    const i = toInt(start);
    if (i === undefined) return { invalid: start };
    from = clampIndex(i, 0, length);
  }
  if (end !== null) {
    const i = toIntCeil(end);
    if (i === undefined) return { invalid: end };
    to = clampIndex(i, from, length);
  }
  return [from, to];
}

function sliceString(budget: Budget, text: string, end: unknown, start: unknown): unknown {
  budget.step(text.length >>> 4);
  const length = countCodePoints(text);
  const bounds = sliceBounds(start, end, length);
  if (!Array.isArray(bounds)) return faults.stringIndexNotNumber(bounds.invalid);
  if (length === text.length) return text.slice(...bounds);
  budget.allocate(text.length * 8);
  return Array.from(text)
    .slice(...bounds)
    .join('');
}

/** `value[start:end]` */
export function slice(budget: Budget, value: unknown, end: unknown, start: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'string') return sliceString(budget, value, end, start);
  if (!Array.isArray(value)) return faults.expectedArray(value);
  const bounds = sliceBounds(start, end, value.length);
  if (!Array.isArray(bounds)) return faults.arrayIndexNotNumber(bounds.invalid);
  // In gojq a slice shares the memory of its array, so the whole array is a valid path to itself.
  if (bounds[0] === 0 && bounds[1] === value.length) return value;
  budget.allocate((bounds[1] - bounds[0]) * 8);
  return value.slice(...bounds);
}

/** The positions at which the array `needle` occurs in `values`. */
export function indices(budget: Budget, values: unknown[], needle: unknown[]): number[] {
  const found: number[] = [];
  if (needle.length === 0) return found;
  for (let i = 0; i + needle.length <= values.length; i++) {
    if (matchesAt(budget, values, needle, i)) found.push(i);
  }
  return found;
}

export function matchesAt(budget: Budget, values: unknown[], needle: unknown[], start: number): boolean {
  budget.step(1);
  return needle.every((expected, i) => compare(values[start + i], expected, budget) === 0);
}

function characterAt(budget: Budget, text: string, index: number): string | null {
  budget.step(text.length >>> 4);
  const length = countCodePoints(text);
  const i = clampIndex(index, -1, length);
  if (i < 0 || i >= length) return null;
  if (length === text.length) return text.charAt(i);
  let position = 0;
  for (const char of text) if (position++ === i) return char;
  return null;
}

/** `value[key]` for every kind of key: name, number, slice object, or array to search for. */
export function indexValue(budget: Budget, value: unknown, key: unknown): unknown {
  if (typeof key === 'string') {
    if (value === null) return null;
    return isObject(value) ? getKey(value, key) : faults.expectedObject(value);
  }
  if (isNumber(key)) {
    if (value === null) return null;
    const index = toInt(key) as number;
    if (typeof value === 'string') return characterAt(budget, value, index);
    if (!Array.isArray(value)) return faults.expectedArray(value);
    const i = clampIndex(index, -1, value.length);
    return i >= 0 && i < value.length ? (value[i] ?? null) : null;
  }
  if (Array.isArray(key)) {
    if (value === null) return null;
    return Array.isArray(value) ? indices(budget, value, key) : faults.expectedArray(value);
  }
  if (isObject(key)) {
    if (value === null) return null;
    if (!Object.hasOwn(key, 'start') || !Object.hasOwn(key, 'end')) return faults.expectedStartEnd(key);
    return slice(budget, value, getKey(key, 'end'), getKey(key, 'start'));
  }
  if (Array.isArray(value)) return faults.arrayIndexNotNumber(key);
  if (typeof value === 'string') return faults.stringIndexNotNumber(key);
  return faults.keyNotString(key);
}

/** `getpath(path)` */
export function getPath(budget: Budget, value: unknown, path: unknown): unknown {
  if (!Array.isArray(path)) return faults.type1('getpath', value, path);
  let current = value;
  for (const key of path) {
    if (current !== null && !Array.isArray(current) && !isObject(current)) {
      return faults.type1('getpath', value, path);
    }
    budget.step(1);
    current = indexValue(budget, current, plain(key));
    if (current instanceof Fault) return faults.wrap1('getpath', value, path, current);
  }
  return current;
}

/** `setpath(path; replacement)` */
export function setPath(
  budget: Budget,
  value: unknown,
  path: unknown,
  replacement: unknown,
  allocator = new Allocator(),
): unknown {
  if (!Array.isArray(path)) return faults.type1('setpath', value, path);
  const updated = new Update(budget, path, replacement, allocator).apply(value, 0);
  return updated instanceof Fault ? faults.wrap2('setpath', value, path, replacement, updated) : updated;
}

/** `delpaths(paths)` */
export function deletePaths(
  budget: Budget,
  value: unknown,
  paths: unknown,
  allocator = new Allocator(),
): unknown {
  if (!Array.isArray(paths)) return faults.type1('delpaths', value, paths);
  if (paths.length === 0) return value;
  // Deletes only after all paths are applied, because a deletion moves the elements behind it.
  let current = value;
  for (const path of paths) {
    if (!Array.isArray(path)) return faults.wrap1('delpaths', value, paths, faults.expectedArray(path));
    current = new Update(budget, path, DELETED, allocator).apply(current, 0);
    if (current instanceof Fault) return faults.wrap1('delpaths', value, paths, current);
  }
  return dropDeleted(budget, current, allocator);
}

/** Replaces the value at one path, copying what the allocator does not own. */
class Update {
  private readonly budget: Budget;
  private readonly path: unknown[];
  private readonly replacement: unknown;
  private readonly allocator: Allocator;

  constructor(budget: Budget, path: unknown[], replacement: unknown, allocator: Allocator) {
    this.budget = budget;
    this.path = path;
    this.replacement = replacement;
    this.allocator = allocator;
  }

  apply(value: unknown, depth: number): unknown {
    this.budget.step(1);
    if (depth === this.path.length) return this.replacement;
    const key = plain(this.path[depth]);
    if (typeof key === 'string') {
      if (value === DELETED) return value;
      return value === null || isObject(value)
        ? this.setKey(value, key, depth + 1)
        : faults.expectedObject(value);
    }
    if (isNumber(key) || isObject(key)) {
      if (value === DELETED) return value;
      if (value !== null && !Array.isArray(value)) return faults.expectedArray(value);
      return isNumber(key)
        ? this.setIndex(value, toInt(key) as number, depth + 1)
        : this.setSlice(value, key, depth + 1);
    }
    return Array.isArray(value) ? faults.arrayIndexNotNumber(key) : faults.keyNotString(key);
  }

  private get deletes(): boolean {
    return this.replacement === DELETED;
  }

  private setKey(object: JqObject | null, key: string, depth: number): unknown {
    const exists = object !== null && Object.hasOwn(object, key);
    if (!exists && this.deletes) return object;
    const value = this.apply(exists ? (object[key] ?? null) : null, depth);
    if (value instanceof Fault) return value;
    let target = object;
    if (target === null || !this.allocator.owns(target)) {
      target = this.allocator.take({ ...target });
      this.budget.allocate(Object.keys(target).length * 32);
    }
    setKey(target, key, value);
    return target;
  }

  private setIndex(array: unknown[] | null, index: number, depth: number): unknown {
    const length = array === null ? 0 : array.length;
    let i = clampIndex(index, -1, length);
    if (i < 0) return this.deletes ? array : faults.negativeIndex(index);
    if (i >= length) {
      if (this.deletes) return array;
      if (index >= MAX_INDEX) return faults.indexTooLarge(index);
      i = index;
    }
    const value = this.apply(array?.[i] ?? null, depth);
    if (value instanceof Fault) return value;
    let target = array;
    if (target === null || !this.allocator.owns(target)) {
      this.budget.allocate(length * 8);
      target = this.allocator.take(target === null ? [] : target.slice());
    }
    if (i > target.length) {
      this.budget.allocate((i - target.length) * 8);
      while (target.length < i) target.push(null);
    }
    target[i] = value;
    return target;
  }

  private setSlice(array: unknown[] | null, bounds: JqObject, depth: number): unknown {
    if (!Object.hasOwn(bounds, 'start') || !Object.hasOwn(bounds, 'end')) {
      return faults.expectedStartEnd(bounds);
    }
    const source = array ?? [];
    const range = sliceBounds(getKey(bounds, 'start'), getKey(bounds, 'end'), source.length);
    if (!Array.isArray(range)) return faults.arrayIndexNotNumber(range.invalid);
    const [start, end] = range;
    if (start === end && this.deletes) return array;
    const value = this.apply(source.slice(start, end), depth);
    if (value instanceof Fault) return value;
    if (value !== DELETED && !Array.isArray(value)) return faults.expectedArray(value);
    const items = value === DELETED ? new Array<unknown>(end - start).fill(DELETED) : value;
    this.budget.allocate(items.length * 8);
    if (array !== null && items.length === end - start && this.allocator.owns(array)) {
      items.forEach((item, i) => {
        array[start + i] = item;
      });
      return array;
    }
    this.budget.allocate(source.length * 8);
    return this.allocator.take(source.slice(0, start).concat(items, source.slice(end)));
  }
}

/** Removes the marks of {@link deletePaths}. Only objects the allocator owns can contain one. */
function dropDeleted(budget: Budget, value: unknown, allocator: Allocator): unknown {
  if (value === DELETED) return null;
  if (typeof value !== 'object' || value === null || !allocator.owns(value)) return value;
  if (Array.isArray(value)) {
    budget.step(value.length);
    let kept = 0;
    for (const item of value) {
      if (item !== DELETED) value[kept++] = dropDeleted(budget, item, allocator);
    }
    value.length = kept;
    return value;
  }
  const object = value as JqObject;
  for (const key of Object.keys(object)) {
    budget.step(1);
    if (object[key] === DELETED) delete object[key];
    else dropDeleted(budget, object[key], allocator);
  }
  return object;
}
