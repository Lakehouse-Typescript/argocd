/** Lists the fields that a value sets. */
import { isObject, type JsonObject } from '../json/index.ts';
import { ElementMap, FieldSet } from './field-set.ts';
import type { PathElement } from './path.ts';
import type { ListType, MapType, Schema, TypeRef } from './schema.ts';
import {
  type AtomHandler,
  entryType,
  handleAtom,
  isEmptyMap,
  type Problem,
  resolveType,
  shapeOf,
  tryItemElement,
} from './walk.ts';

/** Returns the set of all leaf fields and list items of a value. Adds what does not fit the type to `problems`. */
export function toFieldSet(schema: Schema, ref: TypeRef, value: unknown, problems: Problem[]): FieldSet {
  /** Adds the fields below a value to `set`. Returns true when the value itself is a leaf. */
  function visit(child: unknown, childRef: TypeRef, set: FieldSet): boolean {
    const atom = resolveType(schema, childRef, problems);
    return atom !== undefined && handleAtom(atom, shapeOf(atom, child), handlerFor(child, set)) === true;
  }

  const handlerFor = (current: unknown, set: FieldSet): AtomHandler<boolean> => ({
    scalar: () => true,
    list(type) {
      if (type.elementRelationship === 'atomic') return true;
      if (Array.isArray(current)) visitItems(type, current, set);
      return false;
    },
    map(type) {
      if (type.elementRelationship === 'atomic') return true;
      if (isObject(current)) visitEntries(type, current, set);
      return false;
    },
  });

  function visitChild(
    child: unknown,
    childRef: TypeRef,
    set: FieldSet,
    element: PathElement,
    own: boolean,
  ): void {
    const below = new FieldSet();
    if (visit(child, childRef, below) || own) set.add(element);
    set.setChildren(element, below);
  }

  /** Items with the same key are owned together, without a look inside. */
  function visitItems(type: ListType, items: readonly unknown[], set: FieldSet): void {
    const counts = new ElementMap<number>();
    const elements = items.map((_, i) => tryItemElement(schema, type, items, i, problems));
    for (const element of elements) if (element) counts.set(element, (counts.get(element) ?? 0) + 1);
    for (const [i, element] of elements.entries()) {
      if (element === undefined) continue;
      if (counts.get(element) === 1) visitChild(items[i], type.elementType, set, element, true);
      else set.add(element);
    }
  }

  function visitEntries(type: MapType, map: JsonObject, set: FieldSet): void {
    for (const key of Object.keys(map)) {
      const child = map[key];
      if (child === undefined) continue;
      const own = child === null || (isObject(child) && isEmptyMap(child)) || !type.fields.has(key);
      visitChild(child, entryType(type, key), set, key, own);
    }
  }

  const set = new FieldSet();
  visit(value, ref, set);
  return set;
}
