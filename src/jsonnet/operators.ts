/** The operators of the language, and the equality and order of values. */
import type { BinaryNode, UnaryNode } from './ast.ts';
import type { Machine, Task } from './machine.ts';
import { formatVerbose, truncateToInt64 } from './numbers.ts';
import type { TraceElement } from './source.ts';
import { compareStrings } from './text.ts';
import { type Cell, Extended, JArray, JFunction, JObject, ready, typeOf, type Value } from './values.ts';

/** Applies a binary operator to two values. The result is undefined if the machine has to compute it. */
export function binaryOperation(machine: Machine, node: BinaryNode, x: Value, y: Value): Value | undefined {
  switch (node.operator) {
    case '+':
      return addValues(machine, x, y, node);
    case '-':
      return checkNumber(machine, machine.expectNumber(x, node) - machine.expectNumber(y, node), node);
    case '*':
      return checkNumber(machine, machine.expectNumber(x, node) * machine.expectNumber(y, node), node);
    case '/': {
      const dividend = machine.expectNumber(x, node);
      const divisor = machine.expectNumber(y, node);
      if (divisor === 0) machine.fail('Division by zero.', node);
      return checkNumber(machine, dividend / divisor, node);
    }
    case '==':
      machine.trace = node;
      return equalValues(machine, x, y);
    case '!=':
      return machine.start(negated(machine, x, y), node);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      machine.trace = node;
      if (x instanceof JArray && y instanceof JArray) {
        return machine.start(orderedArrays(machine, node, x, y), node);
      }
      return isOrdered(node, compareSimple(machine, x, y));
    }
    default:
      return bitwise(machine, node, x, y);
  }
}

/** Applies a unary operator. */
export function unaryOperation(machine: Machine, node: UnaryNode, x: Value): Value {
  switch (node.operator) {
    case '!':
      return !machine.expectBoolean(x, node);
    case '-':
      return -machine.expectNumber(x, node);
    case '+':
      return machine.expectNumber(x, node);
    case '~':
      return Number(~BigInt(truncateToInt64(machine.expectNumber(x, node))));
  }
}

/** Passes on numbers that Jsonnet can represent, which excludes infinity and NaN. */
export function checkNumber(machine: Machine, value: number, trace: TraceElement = machine.trace): number {
  if (Number.isNaN(value)) machine.fail('Not a number', trace);
  if (!Number.isFinite(value)) machine.fail('Overflow', trace);
  return value;
}

/** The operator `+` for all types. */
export function addValues(machine: Machine, x: Value, y: Value, trace: TraceElement): Value | undefined {
  if (typeof x === 'number' && typeof y === 'number') return checkNumber(machine, x + y, trace);
  if (typeof x === 'string' || typeof y === 'string') {
    if (typeof x === 'string' && typeof y === 'string') return concatenate(machine, x, y);
    return machine.start(concatenateText(machine, x, y), trace);
  }
  if (typeof x === 'number') return machine.expectNumber(y, trace);
  if (x instanceof JObject) {
    return new JObject(new Extended(x.tree, machine.expectObject(y, trace).tree));
  }
  if (x instanceof JArray) {
    const { cells } = machine.expectArray(y, trace);
    machine.chargeCells(x.cells.length + cells.length);
    return new JArray(x.cells.concat(cells));
  }
  machine.fail(`Unexpected type ${typeOf(x)}`, trace);
}

function concatenate(machine: Machine, x: string, y: string): string {
  machine.chargeText(x.length + y.length);
  return x + y;
}

function* concatenateText(machine: Machine, x: Value, y: Value): Task {
  const left = yield machine.toText(x);
  const right = yield machine.toText(y);
  return concatenate(machine, left as string, right as string);
}

function bitwise(machine: Machine, node: BinaryNode, x: Value, y: Value): number {
  const left = machine.expectNumber(x, node);
  const right = machine.expectNumber(y, node);
  for (const value of [left, right]) {
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      const range = `[${Number.MIN_SAFE_INTEGER}, ${Number.MAX_SAFE_INTEGER}]`;
      machine.fail(`Bitwise operator argument ${formatVerbose(value)} outside of range ${range}`, node);
    }
  }
  const { operator } = node;
  const isShift = operator === '<<' || operator === '>>';
  if (isShift && right < 0) machine.fail('Shift by negative exponent.', node);
  const a = BigInt(Math.trunc(left));
  const b = BigInt(Math.trunc(right));
  switch (operator) {
    case '<<':
      return Number(BigInt.asIntN(64, a << (b % 64n)));
    case '>>':
      return Number(a >> (b % 64n));
    case '&':
      return Number(a & b);
    case '|':
      return Number(a | b);
    default:
      return Number(a ^ b);
  }
}

// Order

function isOrdered({ operator }: BinaryNode, order: number): boolean {
  switch (operator) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    default:
      return order >= 0;
  }
}

function* orderedArrays(machine: Machine, node: BinaryNode, x: JArray, y: JArray): Task {
  return isOrdered(node, (yield machine.start(compareArrays(machine, x, y))) as number);
}

/** Compares two values unless both are arrays. Fails for values that have no order. */
function compareSimple(machine: Machine, x: Value, y: Value): number {
  if (typeof x === 'number') return x - machine.expectNumber(y);
  if (typeof x === 'string') return compareStrings(machine.expectString(x), machine.expectString(y));
  if (x instanceof JArray) machine.expectArray(y);
  machine.fail(`Unexpected type ${typeOf(x)}`);
}

/** Negative, zero or positive as `x` sorts before, with or behind `y`. */
export function compareValues(machine: Machine, x: Value, y: Value): number | undefined {
  if (x instanceof JArray && y instanceof JArray) return machine.start(compareArrays(machine, x, y));
  return compareSimple(machine, x, y);
}

function* compareArrays(machine: Machine, left: JArray, right: JArray): Task<number> {
  const outer: { a: Cell[]; b: Cell[]; next: number }[] = [];
  let a = left.cells;
  let b = right.cells;
  for (let i = 0; ; ) {
    if (i === Math.min(a.length, b.length)) {
      if (a.length !== b.length) return a.length - b.length;
      const pending = outer.pop();
      if (pending === undefined) return 0;
      ({ a, b, next: i } = pending);
      continue;
    }
    machine.charge(1);
    const x = ready(a[i]!) ?? (yield machine.force(a[i]!));
    const y = ready(b[i]!) ?? (yield machine.force(b[i]!));
    i++;
    if (x instanceof JArray && y instanceof JArray) {
      outer.push({ a, b, next: i });
      a = x.cells;
      b = y.cells;
      i = 0;
      continue;
    }
    const order = compareSimple(machine, x, y);
    if (order !== 0) return order;
  }
}

// Equality

function* negated(machine: Machine, x: Value, y: Value): Task {
  return !(yield equalValues(machine, x, y));
}

/** Whether two values are equal. Fails for two functions. */
export function equalValues(machine: Machine, x: Value, y: Value): boolean | undefined {
  if (typeof x === 'string') machine.chargeReading(x);
  if (x === null || typeof x !== 'object' || y === null || typeof y !== 'object') return x === y;
  if (x instanceof JFunction && y instanceof JFunction) machine.fail('Cannot test equality of functions');
  if (x instanceof JArray && y instanceof JArray) {
    if (x.cells.length !== y.cells.length) return false;
    return x.cells.length === 0 || machine.start(equalContainers(machine, x, y));
  }
  if (x instanceof JObject && y instanceof JObject) {
    if (!sameNames(x, y)) return false;
    return x.names(false).length === 0 || machine.start(equalContainers(machine, x, y));
  }
  return false;
}

function sameNames(x: JObject, y: JObject): boolean {
  const a = x.names(false);
  const b = y.names(false);
  return a === b || (a.length === b.length && a.every((name, i) => name === b[i]));
}

/** Compares two arrays of the same length or two objects with the same fields. */
function* equalContainers(machine: Machine, left: JArray | JObject, right: JArray | JObject): Task<boolean> {
  const outer: { a: JArray | JObject; b: JArray | JObject; next: number }[] = [];
  let a = left;
  let b = right;
  for (let i = 0; ; ) {
    const names = a instanceof JObject ? a.names(false) : undefined;
    const count = a instanceof JArray ? a.cells.length : names!.length;
    if (i === count) {
      const pending = outer.pop();
      if (pending === undefined) return true;
      ({ a, b, next: i } = pending);
      continue;
    }
    machine.charge(1);
    let x: Value;
    let y: Value;
    if (a instanceof JArray) {
      x = ready(a.cells[i]!) ?? (yield machine.force(a.cells[i]!));
      const cell = (b as JArray).cells[i]!;
      y = ready(cell) ?? (yield machine.force(cell));
    } else {
      x = a.peek(names![i]!) ?? (yield machine.field(a, 0, names![i]!));
      y = (b as JObject).peek(names![i]!) ?? (yield machine.field(b as JObject, 0, names![i]!));
    }
    i++;
    if (x === null || typeof x !== 'object' || y === null || typeof y !== 'object') {
      if (typeof x === 'string') machine.chargeReading(x);
      if (x !== y) return false;
      continue;
    }
    if (x instanceof JFunction || y instanceof JFunction) {
      if (x instanceof JFunction && y instanceof JFunction) machine.fail('Cannot test equality of functions');
      return false;
    }
    if (x instanceof JArray ? !(y instanceof JArray) : y instanceof JArray) return false;
    if (x instanceof JArray && x.cells.length !== (y as JArray).cells.length) return false;
    if (x instanceof JObject && !sameNames(x, y as JObject)) return false;
    outer.push({ a, b, next: i });
    a = x;
    b = y;
    i = 0;
  }
}
