/** Applies the events of a watch to a list that is keyed by name. */
import { keyOf } from './application.ts';

/** One event of a watch. */
export interface Change<T> {
  readonly type: string;
  readonly object: T;
}

/** A new map with some changes. The order of the entries has no meaning. */
export function applyChanges<T extends Parameters<typeof keyOf>[0]>(
  current: ReadonlyMap<string, T>,
  changes: readonly Change<T>[],
): ReadonlyMap<string, T> {
  if (changes.length === 0) return current;
  const next = new Map(current);
  for (const { type, object } of changes) {
    if (type === 'DELETED') next.delete(keyOf(object));
    else next.set(keyOf(object), object);
  }
  return next;
}

/** The entries of a list by their keys. */
export const byKey = <T extends Parameters<typeof keyOf>[0]>(
  items: readonly T[] | null,
): ReadonlyMap<string, T> => new Map((items ?? []).map((item) => [keyOf(item), item]));
