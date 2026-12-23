/**
 * Rewrites a checked tree into one that does the same with less work.
 *
 * "The same" is what expr-lang takes it for: some rewrites change what happens in corner cases, for instance
 * `nil in [""]` is true only after the array has become a map. Argo CD runs optimized expressions, so the same
 * rewrites are made here, in the same order.
 */
import { pow } from '../jq/math.ts';
import { type BinaryNode, type BuiltinNode, type Node, replaceChildren } from './ast.ts';
import { Failure } from './errors.ts';
import { add, compareInts, modulo, multiply, subtract } from './operators.ts';
import { BOOL, FLOAT, INT, type Nature, STRING } from './types.ts';
import { float, GoMap, GoSlice, type Int } from './values.ts';

/** Returns what to put in the place of a node. Runs on the children first. */
type Rewrite = (node: Node) => Node;

export function optimize(root: Node): Node {
  let tree = walk(root, arrayToSet);
  // Each pass may uncover more; expr-lang gives up after as many.
  for (let pass = 0; pass <= 1000; pass++) {
    const folding = new Folding();
    tree = walk(tree, (node) => folding.fold(node));
    if (folding.failure !== undefined) throw folding.failure;
    if (!folding.isApplied) break;
  }
  for (const rewrite of REWRITES) tree = walk(tree, rewrite);
  return tree;
}

/** Rewrites a tree from the leaves up. A node that occurs twice is rewritten once. */
function walk(root: Node, rewrite: Rewrite): Node {
  const done = new Map<Node, Node>();
  const visit = (node: Node): Node => {
    const known = done.get(node);
    if (known !== undefined) return known;
    replaceChildren(node, visit);
    const result = rewrite(node);
    done.set(node, result);
    return result;
  };
  return visit(root);
}

/** The place and nature of the node that is replaced. */
const like = ({ at, nature }: Node): { at: number; nature: Nature | undefined } => ({ at, nature });

const integer = (at: number, value: Int): Node => ({ kind: 'integer', value, at, nature: { type: INT } });
const boolean = (at: number, value: boolean): Node => ({ kind: 'bool', value, at, nature: { type: BOOL } });

/** New nodes that have no counterpart in the source are placed at its start. */
const binary = (operator: string, left: Node, right: Node): Node & BinaryNode => ({
  kind: 'binary',
  operator,
  left,
  right,
  at: 0,
});

const isBuiltin = (node: Node | undefined, name: string): node is Node & BuiltinNode =>
  node?.kind === 'builtin' && node.name === name;

/** `x in ["a", "b"]` looks `x` up in a map. */
function arrayToSet(node: Node): Node {
  if (node.kind !== 'binary' || node.operator !== 'in' || node.right.kind !== 'array') return node;
  const { nodes } = node.right;
  if (nodes.length === 0) return node;
  const isInt = node.left.nature?.type?.kind === 'int' && nodes.every(({ kind }) => kind === 'integer');
  if (!isInt && !nodes.every(({ kind }) => kind === 'string')) return node;
  const set = new GoMap(isInt ? 'map[int]struct {}' : 'map[string]struct {}');
  for (const item of nodes) if (item.kind === 'integer' || item.kind === 'string') set.set(item.value, true);
  return { ...node, right: { kind: 'constant', value: set, at: 0 } };
}

/** Computes what consists of literals only. */
class Folding {
  isApplied = false;
  failure: Failure | undefined;

  fold(node: Node): Node {
    const result = this.compute(node);
    if (result === undefined) return node;
    this.isApplied = true;
    // A part of the node that takes its place moves there.
    result.at = node.at;
    return result;
  }

  private compute(node: Node): Node | undefined {
    switch (node.kind) {
      case 'unary':
        return foldUnary(node.operator, node.node, node.at);
      case 'binary':
        return this.foldBinary(node);
      case 'array':
        return foldArray(node.nodes);
      case 'builtin':
        return mergeFilters(node);
      default:
        return undefined;
    }
  }

  private foldBinary(node: Node & BinaryNode): Node | undefined {
    const { operator, left, right, at } = node;
    switch (operator) {
      case 'and':
      case '&&':
        return foldLogic(node, true);
      case 'or':
      case '||':
        return foldLogic(node, false);
      case '==':
        if (left.kind === 'integer' && right.kind === 'integer')
          return boolean(at, left.value === right.value);
        if (left.kind === 'string' && right.kind === 'string') return boolean(at, left.value === right.value);
        if (left.kind === 'bool' && right.kind === 'bool') return boolean(at, left.value === right.value);
        return undefined;
      case '+':
        if (left.kind !== 'string' || right.kind !== 'string') break;
        return { kind: 'string', value: left.value + right.value, at, nature: { type: STRING } };
      case '%':
        if (left.kind !== 'integer' || right.kind !== 'integer') return undefined;
        if (compareInts(right.value, 0) === 0) {
          this.failure = new Failure('type', 'integer divide by zero', at);
          return undefined;
        }
        return integer(at, modulo(left.value, right.value) as Int);
    }
    return foldArithmetic(operator, left, right, at);
  }
}

const isNumber = (node: Node): node is Node & { kind: 'integer' | 'float'; value: Int } =>
  node.kind === 'integer' || node.kind === 'float';

const INTEGER_OPERATORS = new Map([
  ['+', add],
  ['-', subtract],
  ['*', multiply],
]);

const FLOAT_OPERATORS = new Map<string, (x: number, y: number) => number>([
  ['+', (x, y) => x + y],
  ['-', (x, y) => x - y],
  ['*', (x, y) => x * y],
  ['/', (x, y) => x / y],
  ['**', pow],
  ['^', pow],
]);

function foldArithmetic(operator: string, left: Node, right: Node, at: number): Node | undefined {
  if (!isNumber(left) || !isNumber(right)) return undefined;
  if (left.kind === 'integer' && right.kind === 'integer') {
    const compute = INTEGER_OPERATORS.get(operator);
    if (compute !== undefined) return integer(at, compute(left.value, right.value) as Int);
  }
  const compute = FLOAT_OPERATORS.get(operator);
  if (compute === undefined) return undefined;
  const value = compute(Number(left.value), Number(right.value));
  return { kind: 'float', value, at, nature: { type: FLOAT } };
}

function foldUnary(operator: string, node: Node, at: number): Node | undefined {
  if (operator === '!' || operator === 'not')
    return node.kind === 'bool' ? boolean(at, !node.value) : undefined;
  if (node.kind === 'integer')
    return integer(at, (operator === '-' ? subtract(0, node.value) : node.value) as Int);
  if (node.kind !== 'float') return undefined;
  return { kind: 'float', value: operator === '-' ? -node.value : node.value, at, nature: { type: FLOAT } };
}

/** `neutral` is the value that leaves the other side as it is. */
function foldLogic(node: Node & BinaryNode, neutral: boolean): Node | undefined {
  const { left, right, at, nature } = node;
  const [a, b] = [left, right].map((side) => (side.kind === 'bool' ? side.value : undefined));
  if (a === neutral) return { ...right, at, nature };
  if (b === neutral) return { ...left, at, nature };
  return a !== undefined || b !== undefined ? boolean(at, !neutral) : undefined;
}

function foldArray(nodes: Node[]): Node | undefined {
  if (nodes.length === 0) return undefined;
  const values: unknown[] = [];
  for (const node of nodes) {
    if (node.kind === 'integer' || node.kind === 'string' || node.kind === 'bool') values.push(node.value);
    else if (node.kind === 'float') values.push(float(node.value));
    else return undefined;
  }
  return { kind: 'constant', value: new GoSlice('[]interface {}', values), at: 0 };
}

/** `filter(filter(x, a), b)` becomes `filter(x, a && b)`. */
function mergeFilters(node: Node & BuiltinNode): Node | undefined {
  const [inner, second] = node.args;
  if (node.name !== 'filter' || !isBuiltin(inner, 'filter')) return undefined;
  const [collection, first] = inner.args;
  const both = binary('&&', bodyOf(first), bodyOf(second));
  return builtin(node, 'filter', [collection as Node, { kind: 'predicate', node: both, at: 0 }]);
}

/** The expression inside a predicate. */
const bodyOf = (predicate: Node | undefined): Node => (predicate as Node & { kind: 'predicate' }).node;

const builtin = (replaced: Node, name: string, args: Node[], extra: Partial<BuiltinNode> = {}): Node => ({
  kind: 'builtin',
  name,
  args,
  ...like(replaced),
  ...extra,
});

/** `x in 1..3` becomes `x >= 1 and x <= 3`. */
function rangeToComparison(node: Node): Node {
  if (node.kind !== 'binary' || node.operator !== 'in' || node.left.nature?.type?.kind !== 'int') return node;
  const { left, right } = node;
  if (right.kind !== 'binary' || right.operator !== '..') return node;
  if (right.left.kind !== 'integer' || right.right.kind !== 'integer') return node;
  const comparison = binary('and', binary('>=', left, right.left), binary('<=', left, right.right));
  return { ...comparison, ...like(node) };
}

const usesIndex = (node: Node): boolean => {
  let isUsed = false;
  walk(node, (child) => {
    if (child.kind === 'pointer' && child.name === 'index') isUsed = true;
    return child;
  });
  return isUsed;
};

/** `map(filter(x, a), b)` becomes a filter that also maps. */
function mapInFilter(node: Node): Node {
  if (!isBuiltin(node, 'map')) return node;
  const [filter, predicate] = node.args;
  if (!isBuiltin(filter, 'filter') || filter.map !== undefined || usesIndex(predicate as Node)) return node;
  return builtin(node, 'filter', filter.args, { map: bodyOf(predicate) });
}

/** `len(filter(x, a))` becomes `count(x, a)`. */
function countFiltered(node: Node): Node {
  if (!isBuiltin(node, 'len') || node.args.length !== 1) return node;
  const [filter] = node.args;
  return isBuiltin(filter, 'filter') ? builtin(node, 'count', filter.args) : node;
}

/** `filter(x, a)[index]` and `last(filter(x, a))` become `findLast(x, a)`; likewise with `find`. */
const findFiltered =
  (index: number, wrapper: string, find: string): Rewrite =>
  (node) => {
    let filter: Node | undefined;
    if (node.kind === 'member' && !node.isOptional) {
      if (node.property.kind === 'integer' && node.property.value === index) filter = node.node;
    } else if (isBuiltin(node, wrapper) && node.args.length === 1) {
      filter = node.args[0];
    }
    if (!isBuiltin(filter, 'filter')) return node;
    return builtin(node, find, filter.args, { map: filter.map, throws: node.kind === 'member' });
  };

/** `all(x, a) && all(x, b)` becomes `all(x, a && b)`; likewise with `any` and `none`. */
function combinePredicates(node: Node): Node {
  if (node.kind !== 'binary' || node.left.kind !== 'builtin') return node;
  const { left, right } = node;
  const operator = COMBINED.get(`${left.name} ${node.operator}`);
  if (operator === undefined || !isBuiltin(right, left.name)) return node;
  const [[x, a], [y, b]] = [left.args, right.args];
  if (x === undefined || y === undefined || !isSame(x, y)) return node;
  const both = combinePredicates(binary(operator, bodyOf(a), bodyOf(b)));
  return builtin(node, left.name, [x, { kind: 'predicate', node: both, at: 0 }]);
}

const COMBINED = new Map([
  ['all and', 'and'],
  ['all &&', '&&'],
  ['any or', 'or'],
  ['any ||', '||'],
  ['none and', 'or'],
  ['none &&', '||'],
]);

/** True when two trees say the same. */
function isSame(a: Node, b: Node): boolean {
  // Every node gets the number of the first one with the same description, in which children are such numbers.
  const numbers = new Map<string, number>();
  const known = new Map<Node, number>();
  const numberOf = (node: Node): number => {
    let number = known.get(node);
    if (number === undefined) {
      const children: number[] = [];
      replaceChildren(node, (child) => {
        children.push(numberOf(child));
        return child;
      });
      const description = describe(node, children);
      number = numbers.get(description) ?? numbers.size;
      numbers.set(description, number);
      known.set(node, number);
    }
    return number;
  };
  return a.nature?.type?.name === b.nature?.type?.name && numberOf(a) === numberOf(b);
}

function describe(node: Node, children: number[]): string {
  const { kind } = node;
  const own: unknown[] = [];
  if ('name' in node) own.push(node.name);
  if ('operator' in node) own.push(node.operator);
  if ('isOptional' in node) own.push(node.isOptional);
  if (kind === 'slice') own.push(node.from === undefined, node.to === undefined);
  if (kind === 'constant') own.push(node.value instanceof GoMap ? node.value.sorted() : node.value);
  else if (kind !== 'let' && 'value' in node) own.push(String(node.value));
  return JSON.stringify([kind, own, children], (_, value: unknown) =>
    typeof value === 'bigint' ? `${value}n` : value,
  );
}

/** The bounds of `1..10`. */
function boundsOf(node: Node | undefined): [from: Int, to: Int] | undefined {
  if (node?.kind !== 'binary' || node.operator !== '..') return undefined;
  if (node.left.kind !== 'integer' || node.right.kind !== 'integer') return undefined;
  const [from, to] = [node.left.value, node.right.value];
  return compareInts(to, from) < 0 ? undefined : [from, to];
}

/** Computes sums of constant ranges. */
function sumOfRange(node: Node): Node {
  if (!isBuiltin(node, 'sum') && !isBuiltin(node, 'reduce')) return node;
  const bounds = boundsOf(node.args[0]);
  if (bounds === undefined) return node;
  const [from, to] = bounds;
  const count = add(subtract(to, from), 1);
  const doubled = BigInt(multiply(count, add(from, to)) as Int);
  const sum = add(doubled / 2n, 0);
  const predicate = node.args[1] === undefined ? undefined : bodyOf(node.args[1]);
  let result: unknown;
  if (node.name === 'sum') {
    result = predicate === undefined ? sum : sumOfTerms(sum, count, predicate);
  } else if (predicate !== undefined && isPlusAcc(predicate)) {
    const initial = node.args[2];
    if (initial === undefined) result = sum;
    else if (initial.kind === 'integer') result = add(initial.value, sum);
  }
  return result === undefined ? node : integer(node.at, result as Int);
}

const isItem = (node: Node): boolean => node.kind === 'pointer' && node.name === '';
const isAcc = (node: Node): boolean => node.kind === 'pointer' && node.name === 'acc';

const isPlusAcc = (node: Node): boolean =>
  node.kind === 'binary' &&
  node.operator === '+' &&
  ((isItem(node.left) && isAcc(node.right)) || (isAcc(node.left) && isItem(node.right)));

/** The sum over a range when each term is `#`, or `#` and a constant combined by `+`, `-` or `*`. */
function sumOfTerms(sum: unknown, count: unknown, term: Node): unknown {
  if (isItem(term)) return sum;
  if (term.kind !== 'binary') return undefined;
  const { operator, left, right } = term;
  const isItemFirst = isItem(left) && right.kind === 'integer';
  const constant = isItemFirst ? right : isItem(right) ? left : undefined;
  if (constant?.kind !== 'integer') return undefined;
  if (operator === '*') return multiply(constant.value, sum);
  const total = multiply(count, constant.value);
  if (operator === '+') return add(sum, total);
  if (operator !== '-') return undefined;
  return isItemFirst ? subtract(sum, total) : subtract(total, sum);
}

/** `sum([a, b, c])` becomes `a + (b + c)`. */
function sumOfArray(node: Node): Node {
  if (!isBuiltin(node, 'sum') || node.args.length !== 1) return node;
  const [array] = node.args;
  if (array?.kind !== 'array' || array.nodes.length < 2) return node;
  const total = array.nodes.reduceRight((rest, item) => binary('+', item, rest));
  return { ...total, ...like(node) };
}

/** `sum(map(x, a))` becomes `sum(x, a)`. */
function sumOfMap(node: Node): Node {
  if (!isBuiltin(node, 'sum') || node.args.length !== 1) return node;
  const [mapped] = node.args;
  return isBuiltin(mapped, 'map') ? builtin(node, 'sum', mapped.args) : node;
}

/** The parts of `count(x, a) > 3`. */
function comparedCount(node: Node): [count: Node & BuiltinNode, operator: string, limit: Int] | undefined {
  if (node.kind !== 'binary' || node.right.kind !== 'integer') return undefined;
  const { left, operator, right } = node;
  return isBuiltin(left, 'count') && left.args.length === 2 ? [left, operator, right.value] : undefined;
}

/** `count(x, a) > 0` becomes `any(x, a)`. */
function countToAny(node: Node): Node {
  const [count, operator, limit] = comparedCount(node) ?? [];
  const isAny = (operator === '>' && limit === 0) || (operator === '>=' && limit === 1);
  return count !== undefined && isAny ? builtin(node, 'any', count.args) : node;
}

/** Lets a count that is compared with a constant stop early. */
function limitCount(node: Node): Node {
  const [count, operator, limit] = comparedCount(node) ?? [];
  if (count === undefined || typeof limit !== 'number' || limit < 0) return node;
  let threshold: number;
  if (operator === '>' || operator === '<=') threshold = limit + 1;
  else if (operator === '>=' || operator === '<') threshold = limit;
  else return node;
  if (threshold > 1) count.threshold = threshold;
  return node;
}

const REWRITES: readonly Rewrite[] = [
  rangeToComparison,
  mapInFilter,
  countFiltered,
  findFiltered(-1, 'last', 'findLast'),
  findFiltered(0, 'first', 'find'),
  combinePredicates,
  sumOfRange,
  sumOfArray,
  sumOfMap,
  countToAny,
  limitCount,
];
