/**
 * Turns a tree into closures and runs them.
 *
 * Each closure sets `frame.at` right before it does something that can fail, so that errors point at the same place
 * as those of expr-lang's virtual machine.
 */

import { errorMessage } from '../errors.ts';
import { compilePattern, matchCost } from '../jq/regexp.ts';
import type { BinaryNode, BuiltinNode, MemberNode, Node } from './ast.ts';
import type { Budget } from './budget.ts';
import { type BuiltinContext, builtinOf, sorted } from './builtins.ts';
import { Failure, isStackOverflow, panic } from './errors.ts';
import {
  add,
  asBool,
  asString,
  compareInts,
  divide,
  equal,
  exponent,
  fetch,
  isIn,
  lengthOf,
  less,
  lessOrEqual,
  modulo,
  more,
  moreOrEqual,
  multiply,
  negate,
  pick,
  sequenceOf,
  slice,
  subtract,
  toInt,
} from './operators.ts';
import {
  BoundMethod,
  float,
  fromHost,
  GoMap,
  GoSlice,
  type HostFunction,
  type Int,
  int,
  isFunction,
  isMap,
  isNil,
  isNullish,
  kindName,
  sizeOf,
  toPlain,
  typeName,
  wrongType,
} from './values.ts';

/** The state of one evaluation. */
export interface Frame extends BuiltinContext {
  readonly env: unknown;
  readonly budget: Budget;
  /** Values of `let` variables. Each declaration has its own slot. */
  readonly variables: unknown[];
  /** The innermost predicate that runs. */
  scope: Scope | undefined;
  /** Where the current operation stands in the source. */
  at: number;
}

export type Evaluate = (frame: Frame) => unknown;

/** The array a predicate goes through. */
class Scope {
  readonly length: number;
  index = 0;
  acc: unknown = null;
  private readonly at: (index: number) => unknown;

  constructor(collection: unknown) {
    const items = sequenceOf(collection);
    if (items !== undefined) {
      this.length = items.length;
      this.at = (i) => pick(items, i);
    } else {
      const kind = isNullish(collection) ? 'zero' : kindName(collection);
      this.length = isMap(collection)
        ? sizeOf(collection)
        : panic(`reflect: call of reflect.Value.Len on ${kind} Value`);
      this.at = () => panic(`reflect: call of reflect.Value.Index on ${kind} Value`);
    }
  }

  get item(): unknown {
    return this.at(this.index);
  }
}

/** Stands for the rest of an optional chain after `?.` has found nil. */
const STOP = Symbol('stop');

/** Compiles a tree. The result can run any number of times, but not twice at once in the same frame. */
export function compileTree(root: Node): { evaluate: Evaluate; variableCount: number } {
  const compiler = new Compiler();
  return { evaluate: compiler.compile(root), variableCount: compiler.variableCount };
}

class Compiler {
  variableCount = 0;
  private readonly variables: { name: string; slot: number }[] = [];
  private readonly done = new Map<Node, Evaluate>();

  /** Compiles a node, once: comparisons like `1 < a < 3` share nodes. */
  compile(node: Node): Evaluate {
    let evaluate = this.done.get(node);
    if (evaluate === undefined) {
      evaluate = this.build(node);
      this.done.set(node, evaluate);
    }
    return evaluate;
  }

  private build(node: Node): Evaluate {
    switch (node.kind) {
      case 'nil':
        return () => null;
      case 'integer':
      case 'bool':
      case 'string':
      case 'bytes':
      case 'constant':
        return constant(node.value);
      case 'float':
        return constant(float(node.value));
      case 'identifier':
        return this.identifier(node, node.name);
      case 'unary':
        return this.unary(node, node.operator, node.node);
      case 'binary':
        return this.binary(node);
      case 'chain': {
        const evaluate = this.compile(node.node);
        return (frame) => {
          const value = evaluate(frame);
          return value === STOP || isNil(value) ? null : value;
        };
      }
      case 'member':
        return this.member(node);
      case 'slice':
        return this.slice(node, node.node, node.from, node.to);
      case 'call':
        return this.call(node, node.callee, node.args);
      case 'builtin':
        return this.builtin(node);
      case 'predicate':
        return this.compile(node.node);
      case 'pointer':
        return pointer(node, node.name);
      case 'let':
        return this.declaration(node.name, node.value, node.body);
      case 'sequence': {
        const steps = node.nodes.map((child) => this.compile(child));
        return (frame) => {
          let value: unknown = null;
          for (const step of steps) value = step(frame);
          return value;
        };
      }
      case 'conditional':
        return this.conditional(node, node.condition, node.consequent, node.alternate);
      case 'array':
        return this.array(node, node.nodes);
      case 'map':
        return this.map(node, node.pairs);
    }
  }

  private identifier({ at }: Node, name: string): Evaluate {
    const variable = this.variables.findLast((known) => known.name === name);
    if (variable !== undefined) return ({ variables }) => variables[variable.slot];
    if (name === '$env') return ({ env }) => env;
    return (frame) => {
      frame.at = at;
      return fetch(frame.env, name);
    };
  }

  private unary({ at }: Node, operator: string, operand: Node): Evaluate {
    const evaluate = this.compile(operand);
    if (operator === '+') return evaluate;
    const apply = operator === '-' ? negate : (value: unknown): unknown => !asBool(value);
    return (frame) => {
      const value = evaluate(frame);
      frame.at = at;
      return apply(value);
    };
  }

  private binary(node: Node & BinaryNode): Evaluate {
    const { operator, at } = node;
    const left = this.compile(node.left);
    if (operator === 'matches' && node.right.kind === 'string')
      return matchConstant(node, left, node.right.value);
    const right = this.compile(node.right);
    switch (operator) {
      case 'or':
      case '||':
      case 'and':
      case '&&': {
        const decisive = operator === 'or' || operator === '||';
        return (frame) => {
          const value = left(frame);
          frame.at = at;
          return asBool(value) === decisive ? value : right(frame);
        };
      }
      case '??':
        return (frame) => {
          const value = left(frame);
          return isNil(value) ? right(frame) : value;
        };
    }
    const apply =
      operator === '==' || operator === '!=' ? equality(node) : (OPERATORS.get(operator) as Operator);
    return (frame) => {
      const a = left(frame);
      const b = right(frame);
      frame.at = at;
      frame.budget.stepValue(a);
      frame.budget.stepValue(b);
      return apply(a, b, frame.budget);
    };
  }

  private member(node: Node & MemberNode): Evaluate {
    const { at, isOptional } = node;
    const owner = this.compile(node.node);
    const property = this.compile(node.property);
    return (frame) => {
      const from = owner(frame);
      if (from === STOP || (isOptional && isNil(from))) return STOP;
      const key = property(frame);
      frame.at = at;
      frame.budget.stepValue(from);
      return fetch(from, key);
    };
  }

  private slice({ at }: Node, sliced: Node, fromNode: Node | undefined, toNode: Node | undefined): Evaluate {
    const value = this.compile(sliced);
    const from = fromNode === undefined ? constant(0) : this.compile(fromNode);
    const to = toNode === undefined ? undefined : this.compile(toNode);
    return (frame) => {
      const whole = value(frame);
      frame.at = at;
      const end = to === undefined ? lengthOf(whole) : to(frame);
      const start = from(frame);
      frame.at = at;
      return slice(whole, start, end, frame.budget);
    };
  }

  private call({ at }: Node, callee: Node, argNodes: Node[]): Evaluate {
    const args = argNodes.map((arg) => this.compile(arg));
    const target = this.compile(callee);
    const isChecked = callee.nature?.type?.kind === 'func';
    return (frame) => {
      const values = args.map((arg) => arg(frame));
      const fn = target(frame);
      if (fn === STOP) return STOP;
      frame.at = at;
      if (isNullish(fn)) return panic('invalid operation: cannot call nil');
      if (!isFunction(fn))
        return panic(`invalid operation: cannot call non-function of type ${typeName(fn)}`);
      return callFunction(fn, values, isChecked);
    };
  }

  private declaration(name: string, value: Node, body: Node): Evaluate {
    const evaluate = this.compile(value);
    const slot = this.variableCount++;
    this.variables.push({ name, slot });
    const rest = this.compile(body);
    this.variables.pop();
    return (frame) => {
      frame.variables[slot] = evaluate(frame);
      return rest(frame);
    };
  }

  private conditional({ at }: Node, condition: Node, consequent: Node, alternate: Node): Evaluate {
    const decide = this.compile(condition);
    const [yes, no] = [this.compile(consequent), this.compile(alternate)];
    return (frame) => {
      const value = decide(frame);
      frame.at = at;
      return asBool(value) ? yes(frame) : no(frame);
    };
  }

  private array({ at }: Node, nodes: Node[]): Evaluate {
    const items = nodes.map((node) => this.compile(node));
    return (frame) => {
      const values = items.map((item) => item(frame));
      frame.at = at;
      frame.budget.allocate(values.length);
      return new GoSlice(ANYS, values);
    };
  }

  private map({ at }: Node, pairs: { key: Node; value: Node }[]): Evaluate {
    const entries = pairs.map(({ key, value }) => [this.compile(key), this.compile(value)] as const);
    return (frame) => {
      const values = entries.map(([key, value]) => [key(frame), value(frame)] as const);
      frame.at = at;
      frame.budget.allocate(values.length);
      const map = new GoMap('map[string]interface {}');
      // Filled from the end: of equal keys the first one counts.
      for (const [key, value] of values.toReversed()) map.set(asString(key), value);
      return map;
    };
  }

  private builtin(node: Node & BuiltinNode): Evaluate {
    const { name, at } = node;
    const [first, second, third] = node.args.map((arg) => this.compile(arg));
    const loop = LOOPS.get(name);
    if (loop === undefined || first === undefined) {
      const args = node.args.map((arg) => this.compile(arg));
      const apply = builtinOf(name);
      return (frame) => {
        const values = args.map((arg) => arg(frame));
        frame.at = at;
        for (const value of values) frame.budget.stepValue(value);
        return apply(values, frame);
      };
    }
    const run = loop({
      at,
      predicate: second ?? ((frame) => itemAt(frame, at)),
      result: node.map === undefined ? (frame) => itemAt(frame, at) : this.compile(node.map),
      last: third,
      throws: node.throws === true,
      threshold: node.threshold ?? Number.POSITIVE_INFINITY,
    });
    return (frame) => {
      const collection = first(frame);
      frame.at = at;
      const outer = frame.scope;
      frame.budget.stepValue(collection);
      const scope = new Scope(collection);
      frame.scope = scope;
      const value = run(frame, scope);
      frame.scope = outer;
      return value;
    };
  }
}

const ANYS = '[]interface {}';

const constant =
  (value: unknown): Evaluate =>
  () =>
    value;

const itemAt = (frame: Frame, at: number): unknown => {
  frame.at = at;
  return (frame.scope as Scope).item ?? null;
};

function pointer(node: Node, name: string): Evaluate {
  const { at } = node;
  switch (name) {
    case '':
      return (frame) => itemAt(frame, at);
    case 'index':
      return ({ scope }) => scope?.index;
    case 'acc':
      return ({ scope }) => scope?.acc;
    default:
      throw new Failure('type', `unknown pointer ${name}`, at);
  }
}

/** Calls a method, or a function of the environment, which gets plain values. */
function callFunction(fn: HostFunction | BoundMethod, args: unknown[], isChecked: boolean): unknown {
  try {
    if (fn instanceof BoundMethod) return fn.call(args, isChecked);
    const plain = args.map((arg) => toPlain(arg));
    return fromHost(Reflect.apply(fn, undefined, plain));
  } catch (error) {
    if (error instanceof Failure || isStackOverflow(error)) throw error;
    throw new Failure('runtime', errorMessage(error), undefined, { cause: error });
  }
}

// Operators.

type Operator = (a: unknown, b: unknown, budget: Budget) => unknown;

/** Comparing text with nil gives false. */
const onText =
  (compare: (a: string, b: string) => boolean): Operator =>
  (a, b) =>
    !isNil(a) && !isNil(b) && compare(asString(a), asString(b));

function range(a: unknown, b: unknown, budget: Budget): GoSlice {
  const [from, to] = [toInt(a), toInt(b)];
  const size = add(subtract(to, from), 1) as Int;
  const length = compareInts(size, 0) > 0 ? Number(size) : 0;
  budget.allocate(length);
  const isSmall = typeof from === 'number' && typeof to === 'number';
  return new GoSlice(
    '[]int',
    Array.from({ length }, (_, i) => (isSmall ? from + i : int(BigInt(from) + BigInt(i)))),
  );
}

function matches(value: unknown, pattern: string, budget: Budget): boolean {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) return wrongType(value, '[]uint8');
  const text = typeof value === 'string' ? value : Buffer.from(value).toString();
  const regexp = compile(pattern);
  const cost = matchCost(regexp, text.length);
  if (cost === undefined) {
    throw new Failure('budget', 'regular expression is too expensive for the length of its input');
  }
  budget.step(cost);
  return regexp.matcher(text).find();
}

function compile(pattern: string): ReturnType<typeof compilePattern> {
  try {
    return compilePattern(pattern);
  } catch (error) {
    return panic(errorMessage(error));
  }
}

function matchConstant({ at }: Node, left: Evaluate, pattern: string): Evaluate {
  try {
    compilePattern(pattern);
  } catch (error) {
    throw new Failure('syntax', errorMessage(error), at);
  }
  return (frame) => {
    const value = left(frame);
    frame.at = at;
    return !isNil(value) && matches(value, pattern, frame.budget);
  };
}

const OPERATORS = new Map<string, Operator>([
  ['<', less],
  ['>', more],
  ['<=', lessOrEqual],
  ['>=', moreOrEqual],
  ['+', add],
  ['-', subtract],
  ['*', multiply],
  ['/', divide],
  ['%', modulo],
  ['**', exponent],
  ['^', exponent],
  ['in', isIn],
  ['..', range],
  [
    'matches',
    (a, b, budget) => {
      if (isNil(a) || isNil(b)) return false;
      return matches(a, asString(b), budget);
    },
  ],
  ['contains', onText((a, b) => a.includes(b))],
  ['startsWith', onText((a, b) => a.startsWith(b))],
  ['endsWith', onText((a, b) => a.endsWith(b))],
]);

/** Where the checker found an `int` or a `string` on both sides, expr-lang relies on it. */
function equality(node: Node & BinaryNode): Operator {
  const [l, r] = [node.left.nature?.type?.name, node.right.nature?.type?.name];
  const isEqual: (a: unknown, b: unknown, budget: Budget) => boolean =
    l !== r || (l !== 'int' && l !== 'string')
      ? equal
      : (a, b) => {
          for (const value of [b, a]) if (typeName(value) !== l) wrongType(value, l);
          return a === b;
        };
  return node.operator === '==' ? isEqual : (a, b, budget) => !isEqual(a, b, budget);
}

// Functions with a predicate.

interface LoopParts {
  /** Place of the call. */
  at: number;
  predicate: Evaluate;
  /** What to make of an item that matches. */
  result: Evaluate;
  /** The third argument. */
  last: Evaluate | undefined;
  throws: boolean;
  threshold: number;
}

type Loop = (parts: LoopParts) => (frame: Frame, scope: Scope) => unknown;

/** Runs `visit` for each item until it returns true. */
function each(frame: Frame, scope: Scope, visit: () => boolean | undefined): boolean {
  for (; scope.index < scope.length; scope.index++) {
    frame.budget.step(1);
    if (visit()) return true;
  }
  return false;
}

/** Tests the current item. */
function test(frame: Frame, { predicate, at }: LoopParts): boolean {
  const value = predicate(frame);
  frame.at = at;
  return asBool(value);
}

/** Looks for the first item for which the predicate gives `wanted`. */
const search =
  (wanted: boolean, found: boolean): Loop =>
  (parts) =>
  (frame, scope) =>
    each(frame, scope, () => test(frame, parts) === wanted) ? found : !found;

function find(isBackwards: boolean, wantsIndex: boolean): Loop {
  return (parts) => (frame, scope) => {
    let result: unknown = null;
    const visit = (): boolean => {
      if (!test(frame, parts)) return false;
      result = wantsIndex ? scope.index : parts.result(frame);
      return true;
    };
    if (isBackwards) {
      for (scope.index = scope.length - 1; scope.index >= 0; scope.index--) {
        frame.budget.step(1);
        if (visit()) return result;
      }
    } else if (each(frame, scope, visit)) {
      return result;
    }
    frame.at = parts.at;
    return parts.throws ? panic('reflect: slice index out of range') : null;
  };
}

const count: Loop = (parts) => (frame, scope) => {
  let total = 0;
  each(frame, scope, () => {
    if (test(frame, parts)) total++;
    return total >= parts.threshold;
  });
  return total;
};

const LOOPS = new Map<string, Loop>([
  ['all', search(false, false)],
  ['none', search(true, false)],
  ['any', search(true, true)],
  ['find', find(false, false)],
  ['findIndex', find(false, true)],
  ['findLast', find(true, false)],
  ['findLastIndex', find(true, true)],
  ['count', count],
  [
    'one',
    (parts) => {
      const total = count(parts);
      return (frame, scope) => total(frame, scope) === 1;
    },
  ],
  [
    'filter',
    (parts) => (frame, scope) => {
      const items: unknown[] = [];
      each(frame, scope, () => {
        if (test(frame, parts)) items.push(parts.result(frame));
        return false;
      });
      frame.at = parts.at;
      frame.budget.allocate(items.length);
      return new GoSlice(ANYS, items);
    },
  ],
  [
    'map',
    ({ predicate, at }) =>
      (frame, scope) => {
        const items: unknown[] = [];
        each(frame, scope, () => {
          items.push(predicate(frame));
          return false;
        });
        frame.at = at;
        frame.budget.allocate(items.length);
        return new GoSlice(ANYS, items);
      },
  ],
  [
    'sum',
    ({ predicate, at }) =>
      (frame, scope) => {
        let total: unknown = 0;
        each(frame, scope, () => {
          const value = predicate(frame);
          frame.at = at;
          total = add(value, total, frame.budget);
          return false;
        });
        return total;
      },
  ],
  [
    'groupBy',
    ({ predicate, at }) =>
      (frame, scope) => {
        const groups = new GoMap('map[interface {}][]interface {}');
        const members = new Map<GoSlice, unknown[]>();
        each(frame, scope, () => {
          const key = predicate(frame);
          frame.at = at;
          const item = scope.item ?? null;
          let group = groups.has(key) ? (groups.get(key) as GoSlice) : undefined;
          if (group === undefined) {
            const items: unknown[] = [];
            group = new GoSlice(ANYS, items);
            members.set(group, items);
            groups.set(key, group);
          }
          members.get(group)?.push(item);
          return false;
        });
        return groups;
      },
  ],
  [
    'sortBy',
    ({ predicate, last, at }) =>
      (frame, scope) => {
        const direction = last === undefined ? 'asc' : last(frame);
        frame.at = at;
        if (typeof direction !== 'string') return panic('sortBy order argument must be a string');
        if (direction !== 'asc' && direction !== 'desc') return panic('unknown order, use asc or desc');
        const entries: { value: unknown; item: unknown }[] = [];
        each(frame, scope, () => {
          const value = predicate(frame);
          frame.at = at;
          entries.push({ value, item: scope.item ?? null });
          return false;
        });
        frame.at = at;
        const items = sorted(entries, ({ value }) => value, direction, frame.budget).map(({ item }) => item);
        frame.budget.allocate(items.length);
        return new GoSlice(ANYS, items);
      },
  ],
  [
    'reduce',
    ({ predicate, last, at }) =>
      (frame, scope) => {
        if (last !== undefined) {
          scope.acc = last(frame);
        } else {
          frame.at = at;
          if (scope.length === 0) return panic('reduce of empty array with no initial value');
          scope.acc = scope.item ?? null;
          scope.index = 1;
        }
        each(frame, scope, () => {
          scope.acc = predicate(frame);
          return false;
        });
        return scope.acc;
      },
  ],
]);
