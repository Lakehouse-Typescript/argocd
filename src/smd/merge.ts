/** Puts one value on top of another of the same type. */
import { isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { ElementMap } from './field-set.ts';
import { compareElements, elementText, type PathElement } from './path.ts';
import type { ListType, MapType, Schema, TypeRef } from './schema.ts';
import {
  type AtomHandler,
  addPrefix,
  entryType,
  handleAtom,
  isEmptyMap,
  type Problem,
  problem,
  resolveType,
  scalarProblem,
  shapeOf,
  tryItemElement,
} from './walk.ts';

/**
 * Returns `base` with all fields that `changes` has. Nothing is removed. Items keep the order of `base`, unless
 * `changes` has them in another order. The result shares parts with both arguments. Adds what does not fit the type
 * to `problems`.
 */
export function merge(
  schema: Schema,
  ref: TypeRef,
  base: unknown,
  changes: unknown,
  problems: Problem[],
): unknown {
  /** Merges two values, of which one may be missing (`undefined`). Returns `undefined` when nothing is left. */
  function visit(lhs: unknown, rhs: unknown, childRef: TypeRef): unknown {
    const atom = resolveType(schema, childRef, problems);
    if (!atom) return undefined;
    // When a value changes its kind, the new kind decides.
    return handleAtom(atom, shapeOf(atom, rhs === undefined ? lhs : rhs), handlerFor(lhs, rhs));
  }

  const handlerFor = (lhs: unknown, rhs: unknown): AtomHandler<unknown> => {
    const whole = rhs === undefined ? lhs : rhs;
    return {
      scalar(type) {
        const left = scalarProblem(type, lhs);
        const right = scalarProblem(type, rhs);
        if (left === undefined || right === undefined) return whole;
        problems.push(problem(`lhs: ${left}`), problem(`rhs: ${right}`));
        return undefined;
      },
      list(type) {
        const left = Array.isArray(lhs) ? lhs : [];
        const right = Array.isArray(rhs) ? rhs : [];
        const isLeaf = type.elementRelationship === 'atomic' || (left.length === 0 && right.length === 0);
        return isLeaf ? whole : mergeItems(type, left, right);
      },
      map(type) {
        const left = isObject(lhs) ? lhs : {};
        const right = isObject(rhs) ? rhs : {};
        const isLeaf = type.elementRelationship === 'atomic' || (isEmptyMap(left) && isEmptyMap(right));
        return isLeaf ? whole : mergeEntries(type, left, right);
      },
    };
  };

  function mergeEntries(type: MapType, left: JsonObject, right: JsonObject): JsonObject | undefined {
    const result: JsonObject = {};
    const mergeEntry = (key: string): void => {
      const start = problems.length;
      const merged = visit(own(left, key), own(right, key), entryType(type, key));
      addPrefix(problems, start, key);
      if (merged !== undefined) setOwn(result, key, merged);
    };
    for (const key of Object.keys(left)) if (left[key] !== undefined) mergeEntry(key);
    for (const key of Object.keys(right)) {
      if (right[key] !== undefined && own(left, key) === undefined) mergeEntry(key);
    }
    return isEmptyMap(result) ? undefined : result;
  }

  /** The path elements of all items in order, and the item for each. */
  function indexItems(type: ListType, items: readonly unknown[], allowDuplicates: boolean) {
    const elements: PathElement[] = [];
    const byElement = new ElementMap<unknown>();
    for (let i = 0; i < items.length; i++) {
      const element = tryItemElement(schema, type, items, i, problems);
      if (element === undefined) continue;
      if (!byElement.has(element)) {
        byElement.set(element, items[i]);
      } else if (allowDuplicates) {
        // Items with the same key are not merged with the new one.
        byElement.set(element, null);
      } else {
        problems.push(problem(`duplicate entries for key ${elementText(element)}`));
        continue;
      }
      elements.push(element);
    }
    return { elements, byElement };
  }

  function mergeItems(
    type: ListType,
    lhs: readonly unknown[],
    rhs: readonly unknown[],
  ): unknown[] | undefined {
    const start = problems.length;
    const right = indexItems(type, rhs, false);
    const left = indexItems(type, lhs, true);
    if (problems.length > start) return undefined;

    const result: unknown[] = [];
    const mergeItem = (leftItem: unknown, rightItem: unknown): void => {
      // The original loses the problems of list items: an item that cannot be merged is left out.
      const known = problems.length;
      const merged = visit(leftItem, rightItem, type.elementType);
      problems.length = known;
      if (merged !== undefined) result.push(merged);
    };

    // The items that both lists have, in their new order. `shared[next]` is the next of them to write.
    const shared = right.elements.filter((element) => left.byElement.has(element));
    let next = 0;
    const done = new ElementMap<true>();

    let l = 0;
    let r = 0;
    while (l < left.elements.length || r < right.elements.length) {
      const element = left.elements[l];
      const other = right.elements[r];
      if (element !== undefined) {
        const isShared = right.byElement.has(element);
        if (other !== undefined && isShared) {
          if (compareElements(element, other) === 0) {
            done.set(element, true);
            mergeItem(left.byElement.get(element), right.byElement.get(element));
            l++;
            r++;
            next++;
            continue;
          }
          const following = shared[next];
          if (following !== undefined && compareElements(following, element) !== 0) {
            l++; // Its turn comes later.
            continue;
          }
        }
        if (!isShared) {
          mergeItem(lhs[l], undefined);
          l++;
          continue;
        }
        if (done.has(element)) l++;
      }
      if (other !== undefined) {
        done.set(other, true);
        mergeItem(left.byElement.get(other), right.byElement.get(other));
        r++;
      }
    }
    return result.length > 0 ? result : undefined;
  }

  return visit(base, changes, ref);
}
