/** The functions of the standard library that work on arrays, objects, functions and values of any type. */
import { ElementNode, type Visibility } from './ast.ts';
import { binary, general, ternary, unary } from './define.ts';
import { parseJsonText } from './json.ts';
import { duplicateField, type Machine, type Task } from './machine.ts';
import { compareValues, equalValues } from './operators.ts';
import { sortArray } from './sort.ts';
import { Span } from './source.ts';
import {
  type Builtin,
  type Cell,
  type FieldTemplate,
  JArray,
  JFunction,
  JObject,
  Layer,
  ObjectShape,
  Restricted,
  ready,
  Thunk,
  typeOf,
  type Value,
} from './values.ts';
import { parseYamlText } from './yaml.ts';

const identity = unary('x', (_, x) => x);
const IDENTITY = new JFunction(null, null, identity);

/** Memory for an element of `std.makeArray` before it is evaluated. */
const BYTES_PER_LAZY_CELL = 100;

function length(machine: Machine, x: Value): number {
  if (typeof x === 'string') return machine.text.length(x);
  if (x instanceof JArray) return x.cells.length;
  if (x instanceof JObject) return x.names(false).length;
  if (x instanceof JFunction) return x.parameters.filter(({ optional }) => !optional).length;
  machine.fail(`Unexpected type ${typeOf(x)}`);
}

function trace(machine: Machine, message: Value, rest: Value): Value {
  const text = machine.expectString(message);
  const { loc } = machine.trace;
  const place = loc instanceof Span ? `${loc.file.name}:${loc.file.position(loc.begin).line}` : ':0';
  machine.host.trace(`TRACE: ${place} ${text}`);
  return rest;
}

// Creating and combining arrays

function makeArray(machine: Machine, size: Value, callback: Value): JArray {
  const count = machine.expectInteger(size);
  const callee = machine.expectFunction(callback);
  if (count <= 0) return new JArray([]);
  machine.chargeCells(count, BYTES_PER_LAZY_CELL);
  machine.charge(count);
  const cells = new Array<Cell>(count);
  for (let i = 0; i < count; i++) cells[i] = new Thunk(new ElementNode(callee, i), null);
  return new JArray(cells);
}

function range(machine: Machine, from: Value, to: Value): JArray {
  const first = machine.expectInteger(from);
  const last = machine.expectInteger(to);
  if (last < first) return new JArray([]);
  const count = last - first + 1;
  machine.chargeCells(count);
  machine.charge(count);
  const cells = new Array<Cell>(count);
  for (let i = 0; i < count; i++) cells[i] = first + i;
  return new JArray(cells);
}

function* flatMapArray(machine: Machine, callee: JFunction, array: JArray): Task {
  const cells: Cell[] = [];
  for (const cell of array.cells) {
    let result = machine.call(callee, [cell]);
    if (result === undefined) result = yield;
    const part = machine.expectArray(result).cells;
    machine.chargeCells(part.length, undefined, cells.length + part.length);
    for (const element of part) cells.push(element);
  }
  return new JArray(cells);
}

function* flatMapString(machine: Machine, callee: JFunction, text: string): Task {
  let result = '';
  for (const character of text) {
    result += machine.expectString(yield machine.call(callee, [character]));
    machine.chargeText(result.length);
  }
  return result;
}

function flatMap(machine: Machine, callback: Value, arr: Value): undefined {
  const callee = machine.expectFunction(callback);
  if (arr instanceof JArray) return machine.start(flatMapArray(machine, callee, arr));
  if (typeof arr === 'string') return machine.start(flatMapString(machine, callee, arr));
  machine.fail(`std.flatMap second param must be array / string, got ${typeOf(arr)}`);
}

function* joinStrings(machine: Machine, separator: string, array: JArray): Task {
  let result = '';
  let isFirst = true;
  for (const cell of array.cells) {
    const part = ready(cell) ?? (yield machine.force(cell));
    if (part === null) continue;
    const text = machine.expectString(part);
    machine.chargeText(result.length + separator.length + text.length);
    result += isFirst ? text : separator + text;
    isFirst = false;
  }
  return result;
}

function* joinArrays(machine: Machine, separator: JArray, array: JArray): Task {
  const cells: Cell[] = [];
  let isFirst = true;
  for (const cell of array.cells) {
    const part = ready(cell) ?? (yield machine.force(cell));
    if (part === null) continue;
    const elements = machine.expectArray(part).cells;
    const added = separator.cells.length + elements.length;
    machine.chargeCells(added, undefined, cells.length + added);
    if (!isFirst) for (const element of separator.cells) cells.push(element);
    for (const element of elements) cells.push(element);
    isFirst = false;
  }
  return new JArray(cells);
}

function join(machine: Machine, separator: Value, arr: Value): undefined {
  const array = machine.expectArray(arr);
  if (typeof separator === 'string') return machine.start(joinStrings(machine, separator, array));
  if (separator instanceof JArray) return machine.start(joinArrays(machine, separator, array));
  machine.fail(`join first parameter should be string or array, got ${typeOf(separator)}`);
}

function* filter(machine: Machine, callee: JFunction, array: JArray): Task {
  const cells: Cell[] = [];
  for (const cell of array.cells) {
    let included = machine.call(callee, [cell]);
    if (included === undefined) included = yield;
    if (machine.expectBoolean(included)) cells.push(cell);
  }
  return new JArray(cells);
}

// Folding and searching

function* fold(
  machine: Machine,
  callee: JFunction,
  cells: readonly Cell[],
  init: Value,
  fromRight: boolean,
): Task {
  let accumulator = init;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[fromRight ? cells.length - 1 - i : i]!;
    let next = machine.call(callee, fromRight ? [cell, accumulator] : [accumulator, cell]);
    if (next === undefined) next = yield;
    accumulator = next;
  }
  return accumulator;
}

/** Memory for a string of one character in an array. */
const BYTES_PER_CHARACTER = 32;

function characters(machine: Machine, text: string): string[] {
  machine.chargeCells(text.length, BYTES_PER_CHARACTER);
  return Array.from(text);
}

function folder(name: string, fromRight: boolean): Builtin {
  return ternary(['func', 'arr', 'init'], (machine: Machine, func, arr, init) => {
    const callee = machine.expectFunction(func);
    let cells: readonly Cell[];
    if (arr instanceof JArray) cells = arr.cells;
    else if (typeof arr === 'string') cells = characters(machine, arr);
    else machine.fail(`${name} second parameter should be string or array, got ${typeOf(arr)}`);
    return machine.start(fold(machine, callee, cells, init, fromRight));
  });
}

/** Position of the first element that is equal to a value, or -1. */
function* indexOf(machine: Machine, array: JArray, x: Value): Generator<Value | undefined, number, Value> {
  for (const [i, cell] of array.cells.entries()) {
    const element = ready(cell) ?? (yield machine.force(cell));
    machine.charge(1);
    let equal = equalValues(machine, element, x);
    if (equal === undefined) equal = (yield) as boolean;
    if (equal) return i;
  }
  return -1;
}

function* contains(machine: Machine, array: JArray, x: Value): Task {
  return (yield* indexOf(machine, array, x)) >= 0;
}

function* remove(machine: Machine, array: JArray, x: Value): Task {
  const index = yield* indexOf(machine, array, x);
  return index < 0 ? array : new JArray(array.cells.toSpliced(index, 1));
}

function removeAt(machine: Machine, arr: Value, i: Value): JArray {
  const { cells } = machine.expectArray(arr);
  const index = machine.expectInteger(i);
  // go-jsonnet crashes here.
  if (index < 0 || index >= cells.length) {
    machine.fail(`Index ${index} out of bounds, not within [0, ${cells.length})`);
  }
  machine.chargeCells(cells.length);
  return new JArray(cells.toSpliced(index, 1));
}

function* extreme(machine: Machine, array: JArray, callee: JFunction, sign: number): Task {
  let best: Value = null;
  let bestKey: Value | undefined;
  for (const cell of array.cells) {
    const element = ready(cell) ?? (yield machine.force(cell));
    const key = yield machine.call(callee, [cell]);
    if (bestKey === undefined || ((yield compareValues(machine, bestKey, key)) as number) * sign > 0) {
      best = element;
      bestKey = key;
    }
  }
  return best;
}

function extremeFinder(sign: number): Builtin {
  const optional = [
    { name: 'keyF', value: IDENTITY },
    { name: 'onEmpty', value: undefined },
  ];
  return general(['arr'], optional, (machine, [arr, keyFunction, onEmpty]) => {
    const array = machine.expectArray(arr!);
    const callee = machine.expectFunction(keyFunction!);
    if (array.cells.length > 0) return machine.start(extreme(machine, array, callee, sign));
    return onEmpty ?? (onEmpty === null ? null : failEmpty(machine));
  });
}

function failEmpty(machine: Machine): never {
  machine.fail('Expected at least one element in array. Got none');
}

function* sum(machine: Machine, array: JArray, divisor: number): Task {
  let total = 0;
  for (const cell of array.cells) total += machine.expectNumber(ready(cell) ?? (yield machine.force(cell)));
  return total / divisor;
}

// Objects

function removeKey(machine: Machine, obj: Value, key: Value): JObject {
  const object = machine.expectObject(obj);
  const removed = machine.expectString(key);
  const retained = new Map<string, Visibility>(object.visibility());
  retained.delete(removed);
  machine.chargeCells(retained.size);
  return new JObject(new Restricted(object.tree, retained));
}

/** Merges the objects of an object comprehension, which have a single field at most. */
function* mergeFields(machine: Machine, array: JArray): Task {
  const fields = new Map<string, FieldTemplate>();
  for (const cell of array.cells) {
    const { tree } = machine.expectObject(ready(cell) ?? (yield machine.force(cell)));
    // The desugaring only passes object literals.
    const { shape, env } = tree as Layer;
    for (const [name, field] of shape.fields) {
      if (fields.has(name)) machine.fail(duplicateField(name));
      fields.set(name, { ...field, env, slot: fields.size });
    }
    machine.charge(4);
  }
  return new JObject(new Layer(new ObjectShape(fields), null, null));
}

function primitiveEquals(machine: Machine, x: Value, y: Value): boolean {
  if (x !== null && typeof x === 'object' && typeOf(x) === typeOf(y)) {
    if (x instanceof JFunction) machine.fail('Cannot test equality of functions');
    machine.fail(`primitiveEquals operates on primitive types, got ${typeOf(x)}`);
  }
  return x === y;
}

export const VALUE_BUILTINS: ReadonlyMap<string, Builtin> = new Map([
  ['id', identity],
  ['type', unary('x', (_, x) => typeOf(x))],
  ['length', unary('x', length)],
  ['trace', binary(['str', 'rest'], trace)],
  ['isNull', unary('x', (_, x) => x === null)],
  ['primitiveEquals', binary(['x', 'y'], primitiveEquals)],
  ['equals', binary(['x', 'y'], equalValues)],
  [
    'xnor',
    binary(['x', 'y'], (machine, x, y) => {
      const p = machine.expectBoolean(x);
      return p === machine.expectBoolean(y);
    }),
  ],
  [
    'xor',
    binary(['x', 'y'], (machine, x, y) => {
      const p = machine.expectBoolean(x);
      return p !== machine.expectBoolean(y);
    }),
  ],
  [
    'extVar',
    unary('x', (machine, x) => {
      const name = machine.expectString(x);
      const cell = machine.host.externalVariable(name);
      return cell === undefined ? machine.fail(`Undefined external variable: ${name}`) : machine.force(cell);
    }),
  ],
  ['native', unary('x', (machine, x) => machine.host.nativeFunction(machine.expectString(x)) ?? null)],

  ['makeArray', binary(['sz', 'func'], makeArray)],
  ['range', binary(['from', 'to'], range)],
  ['flatMap', binary(['func', 'arr'], flatMap)],
  [
    '$flatMapArray',
    binary(['func', 'arr'], (machine, func, arr) => {
      const array = machine.expectArray(arr);
      return machine.start(flatMapArray(machine, machine.expectFunction(func), array));
    }),
  ],
  ['join', binary(['sep', 'arr'], join)],
  [
    'reverse',
    unary('arr', (machine, arr) => {
      const { cells } = machine.expectArray(arr);
      machine.chargeCells(cells.length);
      return new JArray(cells.toReversed());
    }),
  ],
  [
    'filter',
    binary(['func', 'arr'], (machine, func, arr) => {
      const array = machine.expectArray(arr);
      return machine.start(filter(machine, machine.expectFunction(func), array));
    }),
  ],
  ['foldl', folder('foldl', false)],
  ['foldr', folder('foldr', true)],
  [
    'member',
    binary(['arr', 'x'], (machine: Machine, arr, x) => {
      if (typeof arr === 'string') return arr.includes(machine.expectString(x));
      if (arr instanceof JArray) return machine.start(contains(machine, arr, x));
      machine.fail('std.member first argument must be an array or a string');
    }),
  ],
  [
    'contains',
    binary(['arr', 'elem'], (machine, arr, x) =>
      machine.start(contains(machine, machine.expectArray(arr), x)),
    ),
  ],
  [
    'remove',
    binary(['arr', 'elem'], (machine, arr, x) => machine.start(remove(machine, machine.expectArray(arr), x))),
  ],
  ['removeAt', binary(['arr', 'i'], removeAt)],
  [
    'sort',
    general(['arr'], [{ name: 'keyF', value: IDENTITY }], (machine, [arr, keyFunction]) => {
      const array = machine.expectArray(arr!);
      return machine.start(sortArray(machine, array, machine.expectFunction(keyFunction!)));
    }),
  ],
  ['minArray', extremeFinder(1)],
  ['maxArray', extremeFinder(-1)],
  ['sum', unary('arr', (machine, arr) => machine.start(sum(machine, machine.expectArray(arr), 1)))],
  [
    'avg',
    unary('arr', (machine, arr) => {
      const array = machine.expectArray(arr);
      if (array.cells.length === 0) machine.fail('Cannot calculate average of an empty array.');
      return machine.start(sum(machine, array, array.cells.length));
    }),
  ],

  [
    'objectFieldsEx',
    binary(['obj', 'hidden'], (machine, obj, hidden) => {
      const object = machine.expectObject(obj);
      return new JArray([...object.names(machine.expectBoolean(hidden))]);
    }),
  ],
  [
    'objectHasEx',
    ternary(['obj', 'fname', 'hidden'], (machine, obj, name, hidden) => {
      const object = machine.expectObject(obj);
      const field = machine.expectString(name);
      return object.hasField(field, machine.expectBoolean(hidden));
    }),
  ],
  ['objectRemoveKey', binary(['obj', 'key'], removeKey)],
  [
    '$objectFlatMerge',
    unary('x', (machine, x) => machine.start(mergeFields(machine, machine.expectArray(x)))),
  ],

  ['parseJson', unary('str', (machine, str) => parseJsonText(machine, machine.expectString(str)))],
  ['parseYaml', unary('str', (machine, str) => parseYamlText(machine, machine.expectString(str)))],
]);
