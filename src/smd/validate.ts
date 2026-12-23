/** Checks a value against its type. */
import { isObject, type JsonObject } from '../json/index.ts';
import { FieldSet } from './field-set.ts';
import { elementText, type PathElement } from './path.ts';
import type { ListType, MapType, Schema, TypeRef } from './schema.ts';
import {
  type AtomHandler,
  addPrefix,
  handleAtom,
  type Problem,
  pointerText,
  problem,
  resolveType,
  scalarProblem,
  shapeOf,
  tryItemElement,
} from './walk.ts';

/** Returns everything in `value` that does not fit the type. */
export function validate(schema: Schema, ref: TypeRef, value: unknown, allowDuplicates: boolean): Problem[] {
  const problems: Problem[] = [];

  function visit(child: unknown, childRef: TypeRef, element?: PathElement): void {
    const start = problems.length;
    const atom = resolveType(schema, childRef, problems);
    if (atom) handleAtom(atom, shapeOf(atom, child), handlerFor(child));
    if (element !== undefined) addPrefix(problems, start, element);
  }

  const handlerFor = (current: unknown): AtomHandler<void> => ({
    scalar(type) {
      const message = scalarProblem(type, current);
      if (message !== undefined) problems.push(problem(message));
    },
    list(type) {
      if (Array.isArray(current)) visitItems(type, current);
      else if (current !== null) problems.push(problem(`expected list, got ${pointerText(current)}`));
    },
    map(type) {
      if (isObject(current)) visitEntries(type, current);
      else if (current !== null) problems.push(problem(`expected map, got ${pointerText(current)}`));
    },
  });

  function visitItems(type: ListType, items: readonly unknown[]): void {
    const seen = new FieldSet();
    for (let i = 0; i < items.length; i++) {
      let element: PathElement = i;
      if (type.elementRelationship === 'associative') {
        const key = tryItemElement(schema, type, items, i, problems);
        if (key === undefined) return;
        if (!allowDuplicates && seen.has([key])) {
          problems.push(problem(`duplicate entries for key ${elementText(key)}`));
        }
        seen.add(key);
        element = key;
      }
      visit(items[i], type.elementType, element);
    }
  }

  function visitEntries(type: MapType, map: JsonObject): void {
    for (const key of Object.keys(map)) {
      if (map[key] === undefined) continue;
      const childRef = type.fields.get(key)?.type ?? type.elementType;
      if (childRef === undefined) {
        problems.push({ path: elementText(key), message: 'field not declared in schema' });
        return;
      }
      visit(map[key], childRef, key);
    }
  }

  visit(value, ref);
  return problems;
}
