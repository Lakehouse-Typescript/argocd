/** Removes fields from a value. */
import { isObject, type JsonObject, setOwn } from '../json/index.ts';
import type { FieldSet } from './field-set.ts';
import type { PathElement } from './path.ts';
import type { ListType, MapType, Schema, TypeRef } from './schema.ts';
import { type AtomHandler, entryType, handleAtom, isEmptyMap, shapeOf, tryItemElement } from './walk.ts';

/**
 * Returns `value` without the given fields and all that is below them. A list or map that loses its last item becomes
 * null, and so does an atomic one that loses only a part. The result shares parts with `value`.
 */
export function removeItems(schema: Schema, ref: TypeRef, value: unknown, fields: FieldSet): unknown {
  const atom = schema.resolve(ref);
  if (!atom) return null;

  /** What is left of an entry: `undefined` when it goes. */
  const reduce = (child: unknown, childRef: TypeRef, element: PathElement | undefined): unknown => {
    if (element === undefined) return child;
    if (fields.has([element])) return undefined;
    const below = fields.withPrefix(element);
    return below.isEmpty ? child : removeItems(schema, childRef, child, below);
  };

  const handler: AtomHandler<unknown> = {
    scalar: () => value,
    list(type: ListType) {
      if (!Array.isArray(value) || type.elementRelationship === 'atomic') return null;
      // An item without its key fields cannot be meant by any path, so it stays.
      const items = value
        .map((item, i) => reduce(item, type.elementType, tryItemElement(schema, type, value, i, [])))
        .filter((item) => item !== undefined);
      return items.length > 0 ? items : null;
    },
    map(type: MapType) {
      if (!isObject(value) || type.elementRelationship === 'atomic') return null;
      const result: JsonObject = {};
      for (const key of Object.keys(value)) {
        const left = reduce(value[key], entryType(type, key), key);
        if (left !== undefined) setOwn(result, key, left);
      }
      return isEmptyMap(result) ? null : result;
    },
  };
  return handleAtom(atom, shapeOf(atom, value), handler) ?? null;
}
