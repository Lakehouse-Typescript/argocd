/** Finds the differences between two values of the same type. */
import { isObject, type JsonObject, own } from '../json/index.ts';
import { ElementMap, FieldSet } from './field-set.ts';
import type { PathElement } from './path.ts';
import type { ListType, MapType, Schema, TypeRef } from './schema.ts';
import { equalValues } from './value.ts';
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

/** The differences between two values. No field is in more than one of the sets. */
export interface Comparison {
  /** Fields that only the second value has. */
  added: FieldSet;
  /** Fields that both have, with different values. */
  modified: FieldSet;
  /** Fields that only the first value has. */
  removed: FieldSet;
}

/** Compares two values. Adds what does not fit the type to `problems`. */
export function compare(
  schema: Schema,
  ref: TypeRef,
  before: unknown,
  after: unknown,
  problems: Problem[],
): Comparison {
  const added = new FieldSet();
  const modified = new FieldSet();
  const removed = new FieldSet();
  const path: PathElement[] = [];

  /** Compares two values, of which one may be missing (`undefined`). */
  function visit(lhs: unknown, rhs: unknown, childRef: TypeRef): void {
    const atom = resolveType(schema, childRef, problems);
    if (!atom) return;
    const handler = handlerFor(lhs, rhs);
    const left = shapeOf(atom, lhs);
    const right = rhs === undefined ? left : shapeOf(atom, rhs);
    // A value that changes its kind is looked at both ways.
    if (lhs !== undefined && left !== right) handleAtom(atom, left, handler);
    const isLeaf = handleAtom(atom, right, handler);
    if (isLeaf) return;
    if (lhs === undefined) added.insert(path);
    else if (rhs === undefined) removed.insert(path);
  }

  function visitChild(lhs: unknown, rhs: unknown, childRef: TypeRef, element: PathElement): void {
    const start = problems.length;
    path.push(element);
    visit(lhs, rhs, childRef);
    path.pop();
    addPrefix(problems, start, element);
  }

  /** Compares two values as a whole. */
  function leaf(lhs: unknown, rhs: unknown): true {
    if (lhs === undefined) added.insert(path);
    else if (rhs === undefined) removed.insert(path);
    else if (!equalValues(lhs, rhs)) modified.insert(path);
    return true;
  }

  /** The handler methods return true when the values were compared as a whole. */
  const handlerFor = (lhs: unknown, rhs: unknown): AtomHandler<boolean> => ({
    scalar(type) {
      const left = scalarProblem(type, lhs);
      const right = scalarProblem(type, rhs);
      if (left === undefined || right === undefined) return leaf(lhs, rhs);
      problems.push(problem(`lhs: ${left}`), problem(`rhs: ${right}`));
      return false;
    },
    list(type) {
      const left = Array.isArray(lhs) ? lhs : [];
      const right = Array.isArray(rhs) ? rhs : [];
      // Two empty lists are a leaf, so that a change between empty and null is seen.
      if (type.elementRelationship === 'atomic' || (left.length === 0 && right.length === 0)) {
        return leaf(lhs, rhs);
      }
      visitItems(type, left, right);
      return false;
    },
    map(type) {
      const left = isObject(lhs) ? lhs : {};
      const right = isObject(rhs) ? rhs : {};
      if (type.elementRelationship === 'atomic' || (isEmptyMap(left) && isEmptyMap(right))) {
        return leaf(lhs, rhs);
      }
      visitEntries(type, left, right);
      return false;
    },
  });

  function visitEntries(type: MapType, left: JsonObject, right: JsonObject): void {
    for (const key of Object.keys(left)) {
      if (left[key] !== undefined) visitChild(left[key], own(right, key), entryType(type, key), key);
    }
    for (const key of Object.keys(right)) {
      if (right[key] !== undefined && own(left, key) === undefined) {
        visitChild(undefined, right[key], entryType(type, key), key);
      }
    }
  }

  /** Groups list items by their path element. */
  function groupItems(type: ListType, items: readonly unknown[]): ElementMap<unknown[]> {
    const groups = new ElementMap<unknown[]>();
    for (let i = 0; i < items.length; i++) {
      const element = tryItemElement(schema, type, items, i, problems);
      if (element === undefined) continue;
      const group = groups.get(element);
      if (group) group.push(items[i]);
      else groups.set(element, [items[i]]);
    }
    return groups;
  }

  function visitItems(type: ListType, left: readonly unknown[], right: readonly unknown[]): void {
    const leftItems = groupItems(type, left);
    const rightItems = groupItems(type, right);
    leftItems.elements.forEach((element, i) => {
      visitGroup(type, element, leftItems.values[i]!, rightItems.get(element) ?? []);
    });
    rightItems.elements.forEach((element, i) => {
      if (!leftItems.has(element)) visitGroup(type, element, [], rightItems.values[i]!);
    });
  }

  function visitGroup(
    type: ListType,
    element: PathElement,
    left: readonly unknown[],
    right: readonly unknown[],
  ): void {
    if (left.length <= 1 && right.length <= 1) {
      visitChild(left[0], right[0], type.elementType, element);
    } else if (left.length > 1 && right.length > 1) {
      // Items with the same key are compared as if they were one value.
      if (!equalValues(left, right)) modified.insert([...path, element]);
    } else if (left.length > 1) {
      if (right.length > 0) visitChild(undefined, right[0], type.elementType, element);
      removed.insert([...path, element]);
    } else {
      if (left.length > 0) visitChild(left[0], undefined, type.elementType, element);
      added.insert([...path, element]);
    }
  }

  visit(before, after, ref);
  return { added, modified, removed };
}
