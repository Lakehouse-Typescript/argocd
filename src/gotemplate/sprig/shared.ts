/** What several groups of sprig functions need. */

import type { Budget } from '../context.ts';
import { sprintf, stringerText } from '../fmt.ts';
import { fromBytes } from '../text.ts';
import { GoError, GoInt, GoNil, GoSlice, kindOf, typeOf, type Value } from '../values.ts';

/** Go's text for using a nil interface value where its type is needed. */
export const NIL_DEREFERENCE = 'runtime error: invalid memory address or nil pointer dereference';

/** `strval`: the text of any value. */
export function textOf(budget: Budget, value: Value): string {
  if (typeof value === 'string') return value;
  if (value instanceof GoSlice && value.elem === 'uint8') return fromBytes(bytesOf(value));
  if (value instanceof GoNil) return sprintf(budget, '%v', [value]);
  return stringerText(value) ?? sprintf(budget, '%v', [value]);
}

/** The bytes of a `[]uint8`. */
export function bytesOf(slice: GoSlice): Uint8Array {
  return Uint8Array.from(slice.toArray(), (byte) => (byte instanceof GoInt ? Number(byte.value) : 0));
}

/** The kind of a value; fails for nil as `reflect.TypeOf(nil).Kind()` does. */
export function requireKind(value: Value): string {
  if (value === null) throw new GoError(NIL_DEREFERENCE);
  return kindOf(value);
}

/** The value as a list. `complaint` starts the error for anything else, for example `Cannot push on type`. */
export function requireList(budget: Budget, value: Value, complaint: string): GoSlice {
  const kind = requireKind(value);
  if (!(value instanceof GoSlice)) throw new GoError(`${complaint} ${kind}`);
  budget.spend(value.length);
  return value;
}

/** `strslice`: any value as a list of strings. */
export function stringsOf(budget: Budget, value: Value): string[] {
  if (value === null) return [];
  if (!(value instanceof GoSlice)) return [textOf(budget, value)];
  budget.spend(value.length);
  const items = value.toArray();
  return items.filter((item) => item !== null).map((item) => textOf(budget, item));
}

/** A `[]string` built with `append`. */
export function stringList(items: string[]): GoSlice {
  return new GoSlice('string', items);
}

/** Go's text for a failed type assertion on an `interface {}`. */
export function assertionPanic(value: Value, wanted: string): never {
  const actual = value === null ? 'nil' : typeOf(value);
  throw new GoError(`interface conversion: interface {} is ${actual}, not ${wanted}`);
}

/** Runs `convert` and turns the errors of class `expected` into errors of the template. */
export function reporting<T>(expected: abstract new (...args: never[]) => Error, convert: () => T): T {
  try {
    return convert();
  } catch (error) {
    if (error instanceof expected) throw new GoError(error.message);
    throw error;
  }
}
