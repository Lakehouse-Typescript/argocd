/**
 * Finds mistakes that do not depend on the environment, such as `1 + "a"`, and records what is known about the type
 * of every part. Names from the environment are unknown, which goes with everything.
 */

import { errorMessage } from '../errors.ts';
import { compilePattern } from '../jq/regexp.ts';
import type { BinaryNode, BuiltinNode, MemberNode, Node } from './ast.ts';
import { Failure } from './errors.ts';
import { methodOf } from './methods.ts';
import { builtinType, signatureOf } from './signatures.ts';
import {
  ANY,
  ANYS,
  arrayOf,
  BOOL,
  BYTES,
  DURATION,
  dereference,
  elementOf,
  FLOAT,
  func,
  type GoType,
  INT,
  isArray,
  isAssignable,
  isBool,
  isComparable,
  isDuration,
  isInteger,
  isMap,
  isNumber,
  isString,
  isTime,
  isUnknown,
  map,
  mayFit,
  type Nature,
  NIL,
  natureName,
  STRING,
  STRING_MAP,
  TIME,
  UNKNOWN,
} from './types.ts';

/** Checks a tree and stores the {@link Nature} of every node. Throws a {@link Failure} at the first mistake. */
export function check(root: Node): void {
  new Checker().visit(root);
}

const fail = (node: Node, message: string): never => {
  throw new Failure('type', message, node.at);
};

const BOOLEAN: Nature = { type: BOOL };
const INTEGER: Nature = { type: INT };
const isFloat = ({ type }: Nature): boolean => type?.name === FLOAT.name;

const outsidePredicate = (node: Node): never => fail(node, 'cannot use pointer accessor outside predicate');

interface PredicateScope {
  collection: Nature;
  /** What `#index` and `#acc` stand for, where they exist. */
  pointers: ReadonlyMap<string, Nature>;
}

const NO_POINTERS: ReadonlyMap<string, Nature> = new Map();
const INDEX: ReadonlyMap<string, Nature> = new Map([['index', INTEGER]]);
const INDEX_AND_ACC: ReadonlyMap<string, Nature> = new Map([
  ['index', INTEGER],
  ['acc', UNKNOWN],
]);

class Checker {
  private readonly scopes: PredicateScope[] = [];
  private readonly variables: { name: string; nature: Nature }[] = [];

  /** Works out the nature of a node, once: comparisons like `1 < a < 3` share nodes. */
  visit(node: Node): Nature {
    node.nature ??= this.check(node);
    return node.nature;
  }

  private check(node: Node): Nature {
    switch (node.kind) {
      case 'nil':
        return NIL;
      case 'identifier':
        return this.identifier(node.name);
      case 'integer':
        return INTEGER;
      case 'float':
        return { type: FLOAT };
      case 'bool':
        return BOOLEAN;
      case 'string':
        return { type: STRING };
      case 'bytes':
        return { type: BYTES };
      case 'constant':
        return UNKNOWN;
      case 'unary':
        return this.unary(node, node.operator, node.node);
      case 'binary':
        return this.binary(node);
      case 'chain':
        return this.visit(node.node);
      case 'member':
        return this.member(node);
      case 'slice':
        return this.slice(node, node.node, [node.from, node.to]);
      case 'call':
        return this.call(node, node.callee, node.args);
      case 'builtin':
        return this.builtin(node);
      case 'predicate':
        return this.predicate(node.node);
      case 'pointer':
        return this.pointer(node, node.name);
      case 'let':
        return this.declaration(node, node.name, node.value, node.body);
      case 'sequence':
        return node.nodes.map((child) => this.visit(child)).at(-1) as Nature;
      case 'conditional':
        return this.conditional(node.condition, node.consequent, node.alternate);
      case 'array':
        return this.array(node.nodes);
      case 'map':
        for (const { key, value } of node.pairs) {
          this.visit(key);
          this.visit(value);
        }
        return { type: STRING_MAP };
    }
  }

  private identifier(name: string): Nature {
    const variable = this.variables.findLast((known) => known.name === name);
    if (variable !== undefined) return variable.nature;
    const type = builtinType(name);
    return type === undefined ? UNKNOWN : { type, builtin: name };
  }

  private unary(node: Node, operator: string, operand: Node): Nature {
    const nature = dereference(this.visit(operand));
    if (operator === '!' || operator === 'not') {
      if (isBool(nature) || isUnknown(nature)) return BOOLEAN;
    } else {
      if (isNumber(nature)) return nature;
      if (isUnknown(nature)) return UNKNOWN;
    }
    return fail(node, `invalid operation: ${operator} (mismatched type ${natureName(nature)})`);
  }

  private binary(node: BinaryNode & { kind: 'binary' }): Nature {
    const l = dereference(this.visit(node.left));
    const r = dereference(this.visit(node.right));
    const { operator } = node;
    if (operator === 'matches' && node.right.kind === 'string') checkPattern(node, node.right.value);
    const result = operator === 'in' ? membership(node, l, r) : resultOf(operator, l, r);
    return (
      result ??
      fail(node, `invalid operation: ${operator} (mismatched types ${natureName(l)} and ${natureName(r)})`)
    );
  }

  private member(node: MemberNode & { kind: 'member' }): Nature {
    if (node.node.kind === 'identifier' && node.node.name === '$env') return UNKNOWN;
    const owner = this.visit(node.node);
    const property = this.visit(node.property);
    if (isUnknown(owner)) return UNKNOWN;
    const name = node.property.kind === 'string' ? node.property.value : undefined;
    if (name !== undefined) {
      if (owner.isNil) return fail(node, `type nil has no field ${name}`);
      const method = methodOf(natureName(owner), name);
      if (method !== undefined) return { type: method.type, isMethod: true };
    }
    const base = dereference(owner);
    if (isMap(base)) return this.element(node.property, base, property);
    if (isArray(base)) {
      if (!isInteger(property) && !isUnknown(property)) {
        const message = `array elements can only be selected using an integer (got ${natureName(property)})`;
        return fail(node.property, message);
      }
      return elementOf(base);
    }
    if (name === undefined)
      return fail(node, `type ${natureName(base)}[${natureName(property)}] is undefined`);
    return fail(node, `type ${natureName(base)} has no ${node.isMethod ? 'method' : 'field'} ${name}`);
  }

  /** An element of a map. `place` is where a wrong key is reported. */
  private element(place: Node, base: Nature, key: Nature): Nature {
    if (!isAssignable(key, { type: base.type?.key }) && !isUnknown(key)) {
      return fail(place, `cannot use ${natureName(key)} to get an element from ${natureName(base)}`);
    }
    return elementOf(base);
  }

  private slice(node: Node, sliced: Node, limits: (Node | undefined)[]): Nature {
    const nature = this.visit(sliced);
    if (isUnknown(nature)) return UNKNOWN;
    if (!isString(nature) && !isArray(nature)) return fail(node, `cannot slice ${natureName(nature)}`);
    for (const limit of limits) {
      if (limit === undefined) continue;
      const type = this.visit(limit);
      if (!isInteger(type) && !isUnknown(type)) {
        fail(limit, `non-integer slice index ${natureName(dereference(type))}`);
      }
    }
    return nature;
  }

  private call(node: Node, callee: Node, args: Node[]): Nature {
    if (callee.kind === 'identifier' && callee.name === '$env') return fail(node, 'unknown is not callable');
    const nature = this.visit(callee);
    if (isUnknown(nature)) return UNKNOWN;
    if (nature.builtin !== undefined) return this.callBuiltin(node, nature.builtin, args);
    let name = 'function';
    if (callee.kind === 'identifier') name = callee.name;
    if (callee.kind === 'member' && callee.property.kind === 'string') name = callee.property.value;
    if (nature.isNil) return fail(node, `${name} is nil; cannot call nil as function`);
    if (nature.type?.kind !== 'func') return fail(node, `${natureName(nature)} is not callable`);
    const result = this.checkArguments(name, nature, args, node);
    if (result instanceof Failure) throw result;
    return result;
  }

  private callBuiltin(node: Node, name: string, args: Node[]): Nature {
    const signature = signatureOf(name);
    if (signature === undefined) return fail(node, `unknown builtin ${name}`);
    if ('validate' in signature) {
      const types = args.map((arg) => {
        const nature = this.visit(arg);
        return isUnknown(nature) ? ANY : nature.type;
      });
      return attempt(node, () => ({ type: signature.validate(types) }));
    }
    const types = signature.overloads.length === 0 ? [builtinType(name) as GoType] : signature.overloads;
    let failure: Failure | undefined;
    for (const type of types) {
      const result = this.checkArguments(name, { type }, args, node);
      if (!(result instanceof Failure)) return result;
      failure = result;
    }
    throw failure;
  }

  /** Checks the arguments of a function and returns its first result, or what is wrong with them. */
  private checkArguments(name: string, fn: Nature, args: Node[], node: Node): Nature | Failure {
    const { params, results, isVariadic } = (fn.type as GoType).signature as NonNullable<GoType['signature']>;
    const wrong = (place: Node, message: string): Failure => new Failure('type', message, place.at);
    if (results.length === 0) return wrong(node, `func ${name} doesn't return value`);
    if (results.length > 2) return wrong(node, `func ${name} returns more then two values`);
    const inputs = fn.isMethod ? params.slice(1) : params;
    const hasTooMany = !isVariadic && args.length > inputs.length;
    if (hasTooMany || args.length < inputs.length - (isVariadic ? 1 : 0)) {
      // Mistakes in the arguments themselves are reported first.
      for (const arg of args) this.visit(arg);
      return wrong(node, `${hasTooMany ? 'too many' : 'not enough'} arguments to call ${name}`);
    }
    for (const [i, arg] of args.entries()) {
      const nature = this.visit(arg);
      const last = inputs.at(-1) as GoType;
      const input = isVariadic && i >= inputs.length - 1 ? (last.elem as GoType) : (inputs[i] as GoType);
      if (nature.isNil) {
        if (input.kind === 'ptr' || input.kind === 'interface') continue;
        return wrong(arg, `cannot use nil as argument (type ${input.name}) to call ${name}`);
      }
      // All kinds of integers pass here; most functions accept them, others fail when they are called.
      const isFine =
        isUnknown(nature) ||
        (isInteger({ type: input }) && isInteger(nature)) ||
        [nature, dereference(nature)].some((from) => isAssignable(from, { type: input }));
      if (!isFine) {
        const message = `cannot use ${natureName(nature)} as argument (type ${input.name}) to call ${name} `;
        return wrong(arg, message);
      }
    }
    return { type: results[0] };
  }

  private builtin(node: BuiltinNode & { kind: 'builtin' }): Nature {
    const { name, args } = node;
    if (name === 'get') return this.get(node, args);
    const [first, predicate, third] = args;
    if (first === undefined || (predicate?.kind !== 'predicate' && name !== 'count' && name !== 'sum')) {
      return this.callBuiltin(node, name, args);
    }
    const collection = dereference(this.visit(first));
    if (!isArray(collection) && !isUnknown(collection)) {
      fail(first, `builtin ${name} takes only array (got ${natureName(collection)})`);
    }
    if (predicate === undefined) return name === 'count' ? INTEGER : elementOf(collection);

    const pointers = name === 'map' ? INDEX : name === 'reduce' ? INDEX_AND_ACC : NO_POINTERS;
    this.scopes.push({ collection, pointers });
    const result = this.visit(predicate).of as Nature;
    this.scopes.pop();

    if (third !== undefined) {
      const nature = this.visit(third);
      if (name === 'sortBy' && !isString(nature) && !isUnknown(nature)) {
        fail(third, `sortBy order argument must be a string (got ${natureName(nature)})`);
      }
    }
    if (result.isNil) {
      if (name === 'sum') {
        // Checked once more as if it were an ordinary argument.
        if (predicate.kind === 'predicate' && predicate.node.kind === 'pointer')
          outsidePredicate(predicate.node);
        return this.callBuiltin(node, name, args);
      }
      const inputs = name === 'reduce' ? 'two' : 'one';
      return fail(predicate, `predicate should has ${inputs} input and one output param`);
    }
    switch (name) {
      case 'map':
        return arrayOf(result);
      case 'sum':
      case 'reduce':
        return result;
      case 'groupBy':
        return { type: map(ANY, ANYS) };
      case 'sortBy':
        return collection;
    }
    if (!isBool(result) && !isUnknown(result)) {
      fail(predicate, `predicate should return boolean (got ${natureName(result)})`);
    }
    switch (name) {
      case 'filter':
        return isUnknown(collection) ? { type: ANYS } : arrayOf(elementOf(collection));
      case 'find':
      case 'findLast':
        return elementOf(collection);
      case 'count':
      case 'findIndex':
      case 'findLastIndex':
        return INTEGER;
      default:
        return BOOLEAN;
    }
  }

  private get(node: Node, args: Node[]): Nature {
    const [from, key] = args;
    if (args.length !== 2 || from === undefined || key === undefined) {
      return fail(node, `invalid number of arguments (expected 2, got ${args.length})`);
    }
    const base = this.visit(from);
    const property = dereference(this.visit(key));
    if (isUnknown(base)) return UNKNOWN;
    if (isMap(base)) return this.element(key, base, property);
    if (!isArray(base)) return fail(from, `type ${natureName(base)} does not support indexing`);
    if (!isInteger(property) && !isUnknown(property)) {
      fail(key, `non-integer slice index ${natureName(property)}`);
    }
    return elementOf(base);
  }

  private predicate(body: Node): Nature {
    const result = this.visit(body);
    const results = isUnknown(result) ? [ANY] : result.type === undefined ? [] : [result.type];
    return { type: func([ANY], results), of: result };
  }

  private pointer(node: Node, name: string): Nature {
    const scope = this.scopes.at(-1);
    if (scope === undefined) return outsidePredicate(node);
    if (name === '') return elementOf(scope.collection);
    return scope.pointers.get(name) ?? fail(node, `unknown pointer #${name}`);
  }

  private declaration(node: Node, name: string, value: Node, body: Node): Nature {
    if (signatureOf(name) !== undefined) fail(node, `cannot redeclare builtin ${name}`);
    if (this.variables.some((known) => known.name === name)) fail(node, `cannot redeclare variable ${name}`);
    const nature = this.visit(value);
    this.variables.push({ name, nature });
    const result = this.visit(body);
    this.variables.pop();
    return result;
  }

  private conditional(condition: Node, consequent: Node, alternate: Node): Nature {
    const nature = dereference(this.visit(condition));
    if (!isBool(nature) && !isUnknown(nature)) {
      fail(condition, `non-bool expression (type ${natureName(nature)}) used as condition`);
    }
    const a = this.visit(consequent);
    const b = this.visit(alternate);
    if (a.isNil) return b;
    if (b.isNil) return a;
    if (!isAssignable(a, b)) return UNKNOWN;
    if (isArray(a) && isArray(b)) {
      const [x, y] = [elementOf(a), elementOf(b)];
      if (!isAssignable(x, y) || !isAssignable(y, x)) return { type: ANYS };
    }
    return a;
  }

  private array(nodes: Node[]): Nature {
    const natures = nodes.map((node) => this.visit(node));
    const [first] = natures;
    if (first === undefined) return arrayOf(UNKNOWN);
    // Go compares kinds, so that `[1, time.Month(2)]` counts as one type: the last one.
    const isUniform = natures.every(({ type }) => type?.kind === first.type?.kind);
    return isUniform ? arrayOf(natures.at(-1) as Nature) : { type: ANYS };
  }
}

function checkPattern(node: Node, pattern: string): void {
  try {
    compilePattern(pattern);
  } catch (error) {
    fail(node, errorMessage(error));
  }
}

/** Gives a failure without a place the place of `node`. */
function attempt<T>(node: Node, action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof Failure) throw new Failure(error.reason, error.message, error.at ?? node.at);
    throw error;
  }
}

/** The nature of `l in r`, or `undefined` when the two do not fit. */
function membership(node: Node, l: Nature, r: Nature): Nature | undefined {
  if ((isString(l) || isUnknown(l)) && r.type?.kind === 'struct') return BOOLEAN;
  if (isMap(r)) {
    const key: Nature = { type: r.type?.key };
    if (!isUnknown(l) && !isAssignable(l, key)) {
      fail(node, `cannot use ${natureName(l)} as type ${natureName(key)} in map key`);
    }
    return BOOLEAN;
  }
  if (isArray(r)) {
    const element = elementOf(r);
    if (!isComparable(l, element)) {
      fail(node, `cannot use ${natureName(l)} as type ${natureName(element)} in array`);
    }
    return BOOLEAN;
  }
  return isUnknown(r) || (isUnknown(l) && isString(r)) ? BOOLEAN : undefined;
}

/** The nature of `l operator r`, or `undefined` when the two do not fit. */
function resultOf(operator: string, l: Nature, r: Nature): Nature | undefined {
  const both = (check: (nature: Nature) => boolean): boolean => check(l) && check(r);
  /** Both pass the same check, or one is unknown. */
  const agree = (...checks: ((nature: Nature) => boolean)[]): boolean =>
    checks.some(both) || mayFit(l, r, ...checks);
  switch (operator) {
    case '==':
    case '!=':
      return isComparable(l, r) ? BOOLEAN : undefined;
    case 'or':
    case '||':
    case 'and':
    case '&&':
      return agree(isBool) ? BOOLEAN : undefined;
    case '<':
    case '>':
    case '>=':
    case '<=':
      return agree(isNumber, isString, isTime, isDuration) ? BOOLEAN : undefined;
    case '+':
      if (both(isNumber)) return isFloat(l) || isFloat(r) ? { type: FLOAT } : INTEGER;
      if (both(isString)) return { type: STRING };
      if ((isTime(l) && isDuration(r)) || (isDuration(l) && isTime(r))) return { type: TIME };
      if (both(isDuration)) return { type: DURATION };
      return mayFit(l, r, isNumber, isString, isTime, isDuration) ? UNKNOWN : undefined;
    case '-':
      if (both(isNumber)) return isFloat(l) || isFloat(r) ? { type: FLOAT } : INTEGER;
      if (both(isTime) || both(isDuration)) return { type: DURATION };
      if (isTime(l) && isDuration(r)) return { type: TIME };
      return mayFit(l, r, isNumber, isTime, isDuration) ? UNKNOWN : undefined;
    case '*':
      if (both(isNumber)) return isFloat(l) || isFloat(r) ? { type: FLOAT } : INTEGER;
      if (both((nature) => isNumber(nature) || isDuration(nature))) return { type: DURATION };
      return mayFit(l, r, isNumber, isDuration) ? UNKNOWN : undefined;
    case '/':
    case '**':
    case '^':
      return agree(isNumber) ? { type: FLOAT } : undefined;
    case '%':
      return agree(isInteger) ? INTEGER : undefined;
    case '..':
      return agree(isInteger) ? arrayOf(INTEGER) : undefined;
    case 'matches':
      return (isString(r) && l.type?.name === BYTES.name) || agree(isString) ? BOOLEAN : undefined;
    case 'contains':
    case 'startsWith':
    case 'endsWith':
      return agree(isString) ? BOOLEAN : undefined;
    case '??':
      if (l.isNil) return r;
      if (r.isNil) return l;
      return isAssignable(r, l) ? l : UNKNOWN;
    default:
      return undefined;
  }
}
