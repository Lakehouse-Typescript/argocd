/**
 * Compiles a jq program to bytecode for the machine in `machine.ts`.
 *
 * The instruction set and the code generated for each construct follow gojq, because the order in which a jq
 * program backtracks, and the paths it accepts, are visible to users.
 */
import {
  type BinaryOperator,
  callQuery,
  constantIndex,
  constantPath,
  type FuncDef,
  type Index,
  type ObjectEntry,
  type Pattern,
  type Program,
  type Query,
  type StringLiteral,
  type Suffix,
  signedNumber,
  type Term,
  type TermBase,
  termQuery,
  type UpdateOperator,
} from './ast.ts';
import { builtinDefinitions } from './builtins.ts';
import { JqError } from './errors.ts';
import { faults } from './fault.ts';
import { formatFunction, NATIVE_FUNCTIONS, type NativeFunction } from './functions.ts';
import { quote } from './go-strings.ts';
import { Allocator, deletePaths, setPath } from './paths.ts';
import { type JqObject, parseNumber, setKey } from './values.ts';

/** Operation codes. `a`, `b` and `value` are the operands of {@link Instruction}. */
export const OP = {
  nop: 0,
  /** Push `value`. */
  push: 1,
  pop: 2,
  dup: 3,
  /** Replace the top with `value`. */
  const: 4,
  /** Push variable `b` of the scope with id `a`. */
  load: 5,
  store: 6,
  /** Build an object from `a` pairs. */
  object: 7,
  /** Append to the array in a variable. */
  append: 8,
  /** On backtracking, continue at `a`. */
  fork: 9,
  forkTryBegin: 10,
  forkTryEnd: 11,
  forkAlt: 12,
  forkLabel: 13,
  backtrack: 14,
  jump: 15,
  jumpIfNot: 16,
  /** Index the top with the constant `value`. */
  index: 17,
  /** The same for an array pattern, which only accepts arrays. */
  indexArray: 18,
  /** Call the bytecode function at `a`. */
  call: 19,
  /** The same in tail position. */
  callRec: 20,
  /** Call the {@link NativeCall} in `value`. */
  native: 21,
  /** Push a closure: the code at `a` in the current scope. */
  pushClosure: 22,
  callClosure: 23,
  /** Enter a function: scope id `a`, `b` variables. */
  scope: 24,
  ret: 25,
  iterate: 26,
  /** Suspend path tracking while a condition or an index is evaluated. */
  expBegin: 27,
  expEnd: 28,
  pathBegin: 29,
  pathEnd: 30,
} as const;

/** One instruction. */
export interface Instruction {
  op: number;
  a: number;
  b: number;
  value: unknown;
}

/** A call of a function written in TypeScript. */
export interface NativeCall {
  run: NativeFunction['run'];
  keepsSpelling?: boolean | undefined;
  argCount: number;
  /** What the call adds to the path that is being recorded. */
  path: 'none' | 'index' | 'slice' | 'getpath';
}

/** A compiled program. */
export interface Bytecode {
  code: Instruction[];
  /** Positions of the instructions whose operand is an array or object that could reach the caller. */
  containers: number[];
  /** True when the program can put one value into its output several times; see `Machine.checkSize`. */
  canDuplicate: boolean;
  /** True when outputs may contain a `SpelledNumber`. */
  decodesJson: boolean;
}

/** A variable: scope id and position. */
type Slot = readonly [scope: number, index: number];

interface Scope {
  id: number;
  depth: number;
  variableCount: number;
  variables: { name: string; slot: Slot; depth: number }[];
  functions: { name: string; pc: number; argCount: number }[];
}

type Callee = { kind: 'code'; pc: number } | { kind: 'native'; call: NativeCall };

const instruction = (op: number, a = 0, b = 0, value: unknown = null): Instruction => ({ op, a, b, value });

const OPERATOR_FUNCTIONS: Record<Exclude<BinaryOperator, '|' | ',' | 'and' | 'or' | '//'>, string> = {
  '+': '_add',
  '-': '_subtract',
  '*': '_multiply',
  '/': '_divide',
  '%': '_modulo',
  '==': '_equal',
  '!=': '_notequal',
  '>': '_greater',
  '<': '_less',
  '>=': '_greatereq',
  '<=': '_lesseq',
};

const UPDATE_FUNCTIONS: Record<Exclude<UpdateOperator, '=' | '|='>, string> = {
  '+=': '_add',
  '-=': '_subtract',
  '*=': '_multiply',
  '/=': '_divide',
  '%=': '_modulo',
  '//=': '_alternative',
};

const TRUE = termQuery({ kind: 'true' });
const FALSE = termQuery({ kind: 'false' });
const NULL = termQuery({ kind: 'null' });
const IDENTITY = termQuery({ kind: 'identity' });

const native = (name: string): NativeFunction => {
  const fn = NATIVE_FUNCTIONS.get(name);
  if (fn === undefined) throw new JqError('compile', `function not defined: ${name}`);
  return fn;
};

const notDefined = (name: string, args: Query[]): JqError =>
  new JqError('compile', `function not defined: ${name}/${args.length}`);

const NEW_ALLOCATOR: NativeCall = { run: () => new Allocator(), argCount: 0, path: 'none' };
const SET_PATH: NativeCall = {
  run: (budget, v, path, value, allocator) => setPath(budget, v, path, value, allocator as Allocator),
  keepsSpelling: true,
  argCount: 3,
  path: 'none',
};
const DELETE_PATHS: NativeCall = {
  run: (budget, v, paths, allocator) => deletePaths(budget, v, paths, allocator as Allocator),
  argCount: 2,
  path: 'none',
};
const breakCall = (label: string): NativeCall => ({
  run: (_budget, v) => faults.breakLabel(label, v),
  argCount: 0,
  path: 'none',
});

class Compiler {
  readonly code: Instruction[] = [];
  private readonly builtinScope: Scope;
  private scopes: Scope[];
  private scopeCount = 0;
  private canDuplicate = false;
  private decodesJson = false;

  constructor() {
    this.builtinScope = this.newScope();
    this.scopes = [this.newScope()];
  }

  compile(program: Program): Bytecode {
    const scope = this.currentScope;
    const enter = this.reserve();
    for (const { path } of program.imports) {
      throw new JqError('compile', `cannot load module: ${quote(path)}`);
    }
    this.compileQuery(program.query);
    this.emit(OP.ret);
    this.fill(enter, OP.scope, scope.id, scope.variableCount);
    this.optimizeTailCalls();
    this.optimizeInstructions();
    const containers: number[] = [];
    this.code.forEach(({ op, value }, pc) => {
      const isData = op === OP.push || op === OP.const || op === OP.index;
      if (isData && typeof value === 'object' && value !== null) containers.push(pc);
    });
    return { code: this.code, containers, canDuplicate: this.canDuplicate, decodesJson: this.decodesJson };
  }

  // Emitting code.

  private emit(op: number, a = 0, b = 0, value: unknown = null): void {
    this.code.push(instruction(op, a, b, value));
  }

  private emitLoad(slot: Slot): void {
    this.emit(OP.load, slot[0], slot[1]);
  }

  private emitStore(slot: Slot): void {
    this.emit(OP.store, slot[0], slot[1]);
  }

  private emitNative(call: NativeCall): void {
    this.emit(OP.native, 0, 0, call);
  }

  /** Leaves room for an instruction whose operands are not known yet. */
  private reserve(): Instruction {
    const placeholder = instruction(OP.nop);
    this.code.push(placeholder);
    return placeholder;
  }

  private fill(target: Instruction, op: number, a: number, b = 0): void {
    target.op = op;
    target.a = a;
    target.b = b;
  }

  /** Points a reserved jump or fork at the next instruction. */
  private fillHere(target: Instruction, op: number): void {
    this.fill(target, op, this.code.length);
  }

  // Scopes.

  private get currentScope(): Scope {
    return this.scopes[this.scopes.length - 1] as Scope;
  }

  private newScope(): Scope {
    return { id: this.scopeCount++, depth: 0, variableCount: 0, variables: [], functions: [] };
  }

  /** Runs `body` in a nested block: names it defines are forgotten afterwards. */
  private inBlock(body: () => void): void {
    const scope = this.currentScope;
    const variables = scope.variables.length;
    const functions = scope.functions.length;
    scope.depth++;
    body();
    scope.depth--;
    scope.variables.length = variables;
    scope.functions.length = functions;
  }

  private createVariable(name = ''): Slot {
    const scope = this.currentScope;
    const slot: Slot = [scope.id, scope.variableCount++];
    scope.variables.push({ name, slot, depth: scope.depth });
    return slot;
  }

  /** The variable of that name in this block, created when needed. */
  private declareVariable(name: string): Slot {
    const scope = this.currentScope;
    const known = scope.variables.find((v) => v.name === name && v.depth === scope.depth);
    return known === undefined ? this.createVariable(name) : known.slot;
  }

  private lookupVariable(name: string): Slot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const found = this.scopes[i]?.variables.findLast((v) => v.name === name);
      if (found !== undefined) return found.slot;
    }
    return undefined;
  }

  // Queries.

  private compileFuncDef(def: FuncDef, isBuiltin: boolean): void {
    const outer = isBuiltin ? this.builtinScope : this.currentScope;
    const skip = this.reserve();
    outer.functions.push({ name: def.name, pc: this.code.length, argCount: def.params.length });
    const saved = this.scopes;
    const scope = this.newScope();
    this.scopes = isBuiltin ? [this.builtinScope, scope] : [...saved, scope];
    const enter = this.reserve();
    if (def.params.length > 0) {
      const input = this.createVariable();
      this.emitStore(input);
      const values: { name: string; closure: Slot }[] = [];
      for (const param of def.params) {
        const isValue = param.startsWith('$');
        const closure = this.createVariable(isValue ? param.slice(1) : param);
        this.emitStore(closure);
        if (isValue) values.push({ name: param, closure });
      }
      for (const { name, closure } of values) {
        this.emitLoad(input);
        this.emit(OP.expBegin);
        this.emitLoad(closure);
        this.emit(OP.callClosure);
        this.emitStore(this.declareVariable(name));
        this.emit(OP.expEnd);
      }
      this.emitLoad(input);
    }
    this.compileQuery(def.body);
    this.emit(OP.ret);
    this.fill(enter, OP.scope, scope.id, scope.variableCount);
    // Tail calls into a function with parameters must go through its prologue again.
    enter.value = def.params.length;
    this.scopes = saved;
    this.fillHere(skip, OP.jump);
  }

  private compileQuery(query: Query): void {
    for (const def of query.defs) this.compileFuncDef(def, false);
    const { body } = query;
    switch (body.kind) {
      case 'empty':
        throw new JqError('compile', 'missing query (try ".")');
      case 'term':
        this.compileTerm(body.term);
        return;
      case 'bind':
        this.inBlock(() => this.compileBind(body.left, body.right, body.patterns));
        return;
      case 'binary':
        this.compileBinary(body.op, body.left, body.right);
    }
  }

  private compileBinary(op: BinaryOperator | UpdateOperator, left: Query, right: Query): void {
    switch (op) {
      case '|':
        this.compileQuery(left);
        this.compileQuery(right);
        return;
      case ',':
        this.compileComma(left, right);
        return;
      case '//':
        this.compileAlternative(left, right);
        return;
      case 'and':
        this.compileIf(left, toBoolean(right), [], FALSE);
        return;
      case 'or':
        this.compileIf(left, TRUE, [], toBoolean(right));
        return;
      case '=': {
        // `.a[0] = f` needs no path expression.
        const path = constantPath(left);
        if (path === undefined) {
          this.compileFunc('_assign', [left, right]);
          return;
        }
        const input = this.createVariable();
        this.emitStore(input);
        this.emitLoad(input);
        this.compileQuery(right);
        this.emit(OP.push, 0, 0, path);
        this.emitLoad(input);
        const { run } = native('setpath');
        this.emitNative({ run, keepsSpelling: true, argCount: 2, path: 'none' });
        this.canDuplicate = true;
        return;
      }
      case '|=':
        this.compileFunc('_modify', [left, right]);
        return;
      case '+=':
      case '-=':
      case '*=':
      case '/=':
      case '%=':
      case '//=': {
        const name = '$%0';
        this.emit(OP.dup);
        this.compileQuery(right);
        this.emitStore(this.declareVariable(name));
        this.compileFunc('_modify', [left, callQuery(UPDATE_FUNCTIONS[op], [IDENTITY, callQuery(name)])]);
        return;
      }
      default:
        this.compileNative(OPERATOR_FUNCTIONS[op], [left, right]);
    }
  }

  private compileComma(left: Query, right: Query): void {
    const fork = this.reserve();
    this.compileQuery(left);
    const end = this.reserve();
    this.fillHere(fork, OP.fork);
    this.compileQuery(right);
    this.fillHere(end, OP.jump);
  }

  private compileAlternative(left: Query, right: Query): void {
    this.emit(OP.push, 0, 0, false);
    const found = this.createVariable();
    this.emitStore(found);
    const fork = this.reserve();
    this.compileQuery(left);
    this.emit(OP.dup);
    this.emit(OP.jumpIfNot, this.code.length + 4);
    this.emit(OP.push, 0, 0, true);
    this.emitStore(found);
    const end = this.reserve();
    this.emit(OP.pop);
    this.emit(OP.backtrack);
    this.fillHere(fork, OP.fork);
    this.emitLoad(found);
    this.emit(OP.jumpIfNot, this.code.length + 3);
    this.emit(OP.backtrack);
    this.emit(OP.pop);
    this.compileQuery(right);
    this.fillHere(end, OP.jump);
  }

  private compileBind(left: Query, right: Query, patterns: Pattern[]): void {
    this.emit(OP.dup);
    const begin = instruction(OP.expBegin);
    this.code.push(begin);
    this.compileQuery(left);
    const ends: Instruction[] = [];
    let slots: Slot[] = [];
    patterns.forEach((pattern, i) => {
      const isLast = i === patterns.length - 1;
      const fork = isLast ? undefined : this.reserve();
      // An alternative starts with the variables of the previous one unset.
      for (const slot of slots) {
        this.emit(OP.push);
        this.emitStore(slot);
      }
      slots = [];
      this.compilePattern(slots, pattern);
      if (fork !== undefined) {
        ends.push(this.reserve());
        this.fillHere(fork, OP.forkAlt);
      }
    });
    for (const end of ends) this.fillHere(end, OP.jump);
    if (patterns.length === 1 && this.code[this.code.length - 2] === begin) begin.op = OP.nop;
    else this.emit(OP.expEnd);
    this.compileQuery(right);
  }

  private compilePattern(slots: Slot[], pattern: Pattern): void {
    if (pattern.kind === 'variable') {
      const slot = this.declareVariable(pattern.name);
      this.emitStore(slot);
      slots.push(slot);
      return;
    }
    const value = this.createVariable();
    this.emitStore(value);
    if (pattern.kind === 'array') {
      pattern.items.forEach((item, i) => {
        this.emitLoad(value);
        this.emit(OP.indexArray, 0, 0, i);
        this.compilePattern(slots, item);
      });
      return;
    }
    for (const { key, value: inner } of pattern.entries) {
      this.emitLoad(value);
      const isVariable = key.kind === 'name' && key.name.startsWith('$');
      if (key.kind === 'name') {
        this.emit(OP.index, 0, 0, isVariable ? key.name.slice(1) : key.name);
      } else if (key.kind === 'string' && key.string.parts === undefined) {
        this.emit(OP.index, 0, 0, key.string.text);
      } else {
        if (key.kind === 'string') this.compileString(key.string, 'tostring', []);
        else this.compileQuery(key.query);
        this.emitLoad(value);
        this.emit(OP.push);
        this.emitNative({ run: native('_index').run, argCount: 2, path: 'index' });
      }
      if (isVariable) {
        if (inner !== undefined) this.emit(OP.dup);
        this.compilePattern(slots, { kind: 'variable', name: key.name });
      }
      if (inner !== undefined) this.compilePattern(slots, inner);
    }
  }

  // Terms.

  private compileTerm(term: Term): void {
    const last = term.suffixes[term.suffixes.length - 1];
    if (last !== undefined) {
      this.compileSuffix({ base: term.base, suffixes: term.suffixes.slice(0, -1) }, last);
      return;
    }
    this.compileBase(term.base);
  }

  private compileBase(base: TermBase): void {
    switch (base.kind) {
      case 'identity':
        return;
      case 'recurse':
        this.compileFunc('recurse', []);
        return;
      case 'null':
        this.emit(OP.const);
        return;
      case 'true':
      case 'false':
        this.emit(OP.const, 0, 0, base.kind === 'true');
        return;
      case 'index':
        this.compileIndex({ base: { kind: 'identity' }, suffixes: [] }, base.index);
        return;
      case 'func':
        this.compileFunc(base.name, base.args);
        return;
      case 'object':
        this.compileObject(base.entries);
        return;
      case 'array':
        this.compileArray(base.query);
        return;
      case 'number':
        this.emit(OP.const, 0, 0, parseNumber(base.text));
        return;
      case 'unary': {
        const value = signedNumber(base.op, base.term);
        if (value !== undefined) {
          this.emit(OP.const, 0, 0, value);
          return;
        }
        this.compileTerm(base.term);
        this.compileNative(base.op === '+' ? '_plus' : '_negate', []);
        return;
      }
      case 'format':
        this.compileFormat(base.format, base.string);
        return;
      case 'string':
        this.compileString(base.string, 'tostring', []);
        return;
      case 'if':
        this.compileIf(base.cond, base.consequent, base.elifs, base.alternate);
        return;
      case 'try':
        this.compileTry(base.body, base.catch);
        return;
      case 'reduce':
        this.inBlock(() => this.compileReduce(base));
        return;
      case 'foreach':
        this.inBlock(() => this.compileForeach(base));
        return;
      case 'label': {
        const slot = this.declareVariable(`$%${base.name.slice(1)}`);
        this.emit(OP.forkLabel, slot[0], slot[1]);
        this.compileQuery(base.body);
        return;
      }
      case 'break': {
        const slot = this.lookupVariable(`$%${base.name.slice(1)}`);
        if (slot === undefined) throw new JqError('compile', `label not defined: ${base.name}`);
        this.emit(OP.pop);
        this.emitLoad(slot);
        this.emitNative(breakCall(base.name));
        return;
      }
      case 'query':
        this.inBlock(() => this.compileQuery(base.query));
    }
  }

  private compileSuffix(term: Term, suffix: Suffix): void {
    switch (suffix.kind) {
      case 'index':
        this.compileIndex(term, suffix.index);
        return;
      case 'iterate':
        this.compileTerm(term);
        this.emit(OP.iterate);
        return;
      case 'optional': {
        // `.a.b?` only guards the last step.
        const last = term.suffixes[term.suffixes.length - 1];
        let guarded = term;
        if (last !== undefined && last.kind !== 'optional') {
          this.compileTerm({ base: term.base, suffixes: term.suffixes.slice(0, -1) });
          guarded =
            last.kind === 'index'
              ? { base: { kind: 'index', index: last.index }, suffixes: [] }
              : { base: { kind: 'identity' }, suffixes: [last] };
        }
        this.compileTry({ defs: [], body: { kind: 'term', term: guarded } }, undefined);
      }
    }
  }

  private compileIndex(term: Term, index: Index): void {
    const key = constantIndex(index);
    if (key !== undefined) {
      this.compileTerm(term);
      this.emit(OP.index, 0, 0, key);
      return;
    }
    const target: Query = { defs: [], body: { kind: 'term', term } };
    switch (index.kind) {
      case 'string':
        this.compileNative('_index', [target, termQuery({ kind: 'string', string: index.string })]);
        return;
      case 'query':
        this.compileNative('_index', [target, index.query]);
        return;
      case 'slice':
        this.compileNative('_slice', [target, index.end ?? NULL, index.start ?? NULL]);
    }
  }

  private compileIf(
    cond: Query,
    consequent: Query,
    elifs: { cond: Query; consequent: Query }[],
    otherwise: Query | undefined,
  ): void {
    this.emit(OP.dup);
    const duplicate = this.code[this.code.length - 1] as Instruction;
    this.emit(OP.expBegin);
    const start = this.code.length;
    this.inBlock(() => this.compileQuery(cond));
    if (start === this.code.length) this.code.pop();
    else this.emit(OP.expEnd);
    const branch = this.code.length;
    const skip = this.reserve();
    this.inBlock(() => this.compileQuery(consequent));
    const end = this.reserve();
    this.fillHere(skip, OP.jumpIfNot);
    const [next, ...rest] = elifs;
    if (next !== undefined) {
      this.compileIf(next.cond, next.consequent, rest, otherwise);
    } else if (otherwise !== undefined) {
      this.inBlock(() => this.compileQuery(otherwise));
      // When both branches are constants, the input need not be kept for them.
      const thenValue = this.code[branch + 1];
      const elseValue = this.code[branch + 3];
      if (
        branch + 4 === this.code.length &&
        thenValue?.op === OP.const &&
        elseValue?.op === OP.const &&
        this.code[branch + 2] === end
      ) {
        duplicate.op = OP.nop;
        thenValue.op = OP.push;
        elseValue.op = OP.push;
      }
    }
    this.fillHere(end, OP.jump);
  }

  private compileTry(body: Query, handler: Query | undefined): void {
    const begin = this.reserve();
    this.inBlock(() => this.compileQuery(body));
    this.emit(OP.forkTryEnd);
    const end = this.reserve();
    this.fillHere(begin, OP.forkTryBegin);
    if (handler === undefined) this.emit(OP.backtrack);
    else this.inBlock(() => this.compileQuery(handler));
    this.fillHere(end, OP.jump);
  }

  private compileReduce(loop: Extract<TermBase, { kind: 'reduce' }>): void {
    this.emit(OP.dup);
    const state = this.createVariable();
    this.inBlock(() => this.compileQuery(loop.start));
    this.emitStore(state);
    const fork = this.reserve();
    this.compileQuery(loop.source);
    this.compilePattern([], loop.pattern);
    this.emitLoad(state);
    this.inBlock(() => this.compileQuery(loop.update));
    this.emitStore(state);
    this.emit(OP.backtrack);
    this.fillHere(fork, OP.fork);
    this.emit(OP.pop);
    this.emitLoad(state);
  }

  private compileForeach(loop: Extract<TermBase, { kind: 'foreach' }>): void {
    this.emit(OP.dup);
    const state = this.createVariable();
    this.inBlock(() => this.compileQuery(loop.start));
    this.emitStore(state);
    this.compileQuery(loop.source);
    this.compilePattern([], loop.pattern);
    this.emitLoad(state);
    this.inBlock(() => this.compileQuery(loop.update));
    this.emit(OP.dup);
    this.emitStore(state);
    const { extract } = loop;
    if (extract !== undefined) this.inBlock(() => this.compileQuery(extract));
  }

  private compileObject(entries: ObjectEntry[]): void {
    if (entries.length === 0) {
      this.emit(OP.const, 0, 0, {});
      return;
    }
    this.inBlock(() => {
      const input = this.createVariable();
      this.emitStore(input);
      const start = this.code.length;
      for (const entry of entries) this.compileObjectEntry(input, entry);
      this.emit(OP.object, entries.length);
      this.canDuplicate = true;
      this.foldConstantObject(start, entries.length);
    });
  }

  private foldConstantObject(start: number, count: number): void {
    if (this.code.length !== start + count * 3 + 1) return;
    const constant: JqObject = {};
    for (let i = start; i < start + count * 3; i += 3) {
      const [key, load, value] = this.code.slice(i, i + 3) as [Instruction, Instruction, Instruction];
      if (key.op !== OP.push || load.op !== OP.load || value.op !== OP.const) return;
      setKey(constant, key.value as string, value.value);
    }
    this.code.length = start - 1;
    this.emit(OP.const, 0, 0, constant);
  }

  private compileObjectEntry(input: Slot, { key, value }: ObjectEntry): void {
    if (key.kind === 'name' && key.name.startsWith('$')) {
      // `{$x}` means `{x: $x}`; `{$x: v}` uses the value of $x as the key.
      if (value === undefined) this.emit(OP.push, 0, 0, key.name.slice(1));
      this.emitLoad(input);
      this.compileFunc(key.name, []);
    } else if (key.kind === 'query') {
      this.emitLoad(input);
      this.inBlock(() => this.compileQuery(key.query));
    } else if (key.kind === 'string' && key.string.parts !== undefined) {
      this.emitLoad(input);
      this.compileString(key.string, 'tostring', []);
      if (value === undefined) {
        this.emit(OP.dup);
        this.emitLoad(input);
        this.emit(OP.push);
        this.emitNative({ run: native('_index').run, argCount: 2, path: 'index' });
      }
    } else {
      const name = key.kind === 'name' ? key.name : key.string.text;
      this.emit(OP.push, 0, 0, name);
      if (value === undefined) {
        this.emitLoad(input);
        this.emit(OP.index, 0, 0, name);
      }
    }
    if (value !== undefined) {
      this.emitLoad(input);
      this.compileQuery(value);
    }
  }

  private compileArray(query: Query | undefined): void {
    if (query === undefined) {
      this.emit(OP.const, 0, 0, []);
      return;
    }
    this.emit(OP.push, 0, 0, []);
    const array = this.createVariable();
    this.emitStore(array);
    const start = this.code.length;
    const fork = this.reserve();
    this.inBlock(() => this.compileQuery(query));
    this.emit(OP.append, array[0], array[1]);
    // A list of paths, as in `del`, holds only names and numbers.
    if (!isPathCall(query)) this.canDuplicate = true;
    this.emit(OP.backtrack);
    this.fillHere(fork, OP.fork);
    this.emit(OP.pop);
    this.emitLoad(array);
    const isPipe = query.body.kind === 'bind' || (query.body.kind === 'binary' && query.body.op === '|');
    if (!isPipe) this.foldConstantArray(start);
  }

  /** `[1, 2, 3]` compiles to nested forks around constants; replaces them with the array itself. */
  private foldConstantArray(start: number): void {
    const length = this.code.length - start;
    if (length % 3 !== 0) return;
    const count = (length - 3) / 3;
    const values: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const value = this.code[start + i * 2 + count] as Instruction;
      if (this.code[start + i]?.op !== OP.fork || value.op !== OP.const) return;
      if (i < count - 1 && this.code[start + i * 2 + count + 1]?.op !== OP.jump) return;
      values.push(value.value);
    }
    this.code.length = start - 2;
    this.emit(OP.const, 0, 0, values);
  }

  private compileFormat(format: string, string: StringLiteral | undefined): void {
    const name = formatFunction(format);
    const args =
      name === undefined
        ? [termQuery({ kind: 'string', string: { text: format.slice(1), parts: undefined } })]
        : [];
    if (string === undefined) this.compileFunc(name ?? 'format', args);
    else this.compileString(string, name ?? 'format', args);
  }

  /** Compiles a string; interpolated values go through the function `format`. */
  private compileString(string: StringLiteral, format: string, args: Query[]): void {
    if (string.parts === undefined) {
      this.emit(OP.const, 0, 0, string.text);
      return;
    }
    let joined: Query | undefined;
    for (const part of string.parts) {
      const isText = part.body.kind === 'term' && part.body.term.base.kind === 'string';
      const piece: Query = isText
        ? part
        : { defs: [], body: { kind: 'binary', op: '|', left: part, right: callQuery(format, args) } };
      joined =
        joined === undefined
          ? piece
          : { defs: [], body: { kind: 'binary', op: '+', left: joined, right: piece } };
    }
    if (joined !== undefined) this.compileQuery(joined);
  }

  // Calls.

  private compileFunc(name: string, args: Query[]): void {
    const isVariable = name.startsWith('$');
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const scope = this.scopes[i] as Scope;
      const fn = isVariable
        ? undefined
        : scope.functions.findLast((f) => f.name === name && f.argCount === args.length);
      if (fn !== undefined) {
        this.compileCall({ kind: 'code', pc: fn.pc }, args, -1);
        return;
      }
      const variable = args.length === 0 ? scope.variables.findLast((v) => v.name === name) : undefined;
      if (variable !== undefined) {
        if (isVariable) this.emit(OP.pop);
        this.emitLoad(variable.slot);
        if (!isVariable) this.emit(OP.callClosure);
        return;
      }
    }
    if (args.length === 0 && (name === 'env' || name === '$ENV')) {
      this.emit(OP.const, 0, 0, {});
      return;
    }
    if (isVariable) throw new JqError('compile', `variable not defined: ${name}`);
    const pc = this.builtin(name, args.length);
    if (pc !== undefined) {
      this.compileCall({ kind: 'code', pc }, args, -1);
      return;
    }
    this.compileNativeByName(name, args);
  }

  /** Address of a function written in jq, compiled into this program on first use. */
  private builtin(name: string, argCount: number): number | undefined {
    const find = (): number | undefined =>
      this.builtinScope.functions.findLast((f) => f.name === name && f.argCount === argCount)?.pc;
    const known = find();
    if (known !== undefined) return known;
    const defs = builtinDefinitions().get(name);
    if (defs === undefined) return undefined;
    const def = defs.find(({ params }) => params.length === argCount);
    if (def !== undefined) this.compileFuncDef(def, true);
    else if (name === '_assign') this.compileAssign();
    else if (name === '_modify') this.compileModify();
    else if (name === '_last') this.compileLast();
    return find();
  }

  private compileNativeByName(name: string, args: Query[]): void {
    const fn = NATIVE_FUNCTIONS.get(name);
    if (fn === undefined || !fn.argCounts.includes(args.length)) throw notDefined(name, args);
    switch (name) {
      case 'empty':
        this.emit(OP.backtrack);
        return;
      case 'path':
        this.emit(OP.pathBegin);
        this.compileNative(name, args);
        this.code.pop();
        this.emit(OP.pathEnd);
        return;
      case 'builtins':
        this.emitNative({ run: () => builtinNames(), argCount: 0, path: 'none' });
        return;
      case 'input':
        throw new JqError('compile', 'input(s)/0 is not allowed');
      case 'debug':
        // `debug` needs an output for messages, which a library does not have.
        for (const arg of args) this.compileQuery(arg);
        throw notDefined(name, args);
      default:
        this.compileNative(name, args);
    }
  }

  private compileNative(name: string, args: Query[]): void {
    const fn = native(name);
    if (name === 'setpath') this.canDuplicate = true;
    const path =
      name === '_index' ? 'index' : name === '_slice' ? 'slice' : name === 'getpath' ? 'getpath' : 'none';
    const indexing = path === 'index' || path === 'slice' ? 1 : path === 'getpath' ? 0 : -1;
    if (name === 'fromjson') this.decodesJson = true;
    const { run, keepsSpelling } = fn;
    const call: NativeCall = { run, keepsSpelling, argCount: args.length, path };
    this.compileCall({ kind: 'native', call }, args, indexing);
    if (fn.iterates) this.emit(OP.iterate);
  }

  /**
   * Compiles the arguments and the call. A native function receives values, a bytecode function closures.
   * `indexing` is the first argument that is not part of the path expression around the call, or -1.
   */
  private compileCall(callee: Callee, args: Query[], indexing: number): void {
    const emitCall = (): void => {
      if (callee.kind === 'code') this.emit(OP.call, callee.pc);
      else this.emitNative(callee.call);
    };
    if (args.length === 0) {
      emitCall();
      return;
    }
    const input = this.createVariable();
    this.emitStore(input);
    if (indexing >= 0) this.emit(OP.expBegin);
    for (let i = args.length - 1; i >= 0; i--) {
      const start = this.code.length;
      const pc = start + 1;
      this.compileFuncDef({ name: `lambda:${pc}`, params: [], body: args[i] as Query }, false);
      const body = this.code[pc + 1];
      if (callee.kind === 'code') {
        this.emit(OP.pushClosure, pc);
      } else if (this.code.length - pc === 2) {
        // The argument is `.`: no function needed.
        this.code.length = start;
        this.emitLoad(input);
        this.currentScope.functions.pop();
      } else if (this.code.length - pc === 3 && body !== undefined) {
        // The argument is a single instruction: run it in place.
        this.code.length = start;
        if (body.op === OP.const) {
          this.emit(OP.push, 0, 0, body.value);
        } else {
          this.emitLoad(input);
          this.code.push(body);
        }
        this.currentScope.functions.pop();
      } else {
        this.emitLoad(input);
        this.emit(OP.pushClosure, pc);
        this.emit(OP.callClosure);
      }
      if (i === indexing) {
        const previous = this.code[this.code.length - 2];
        if (previous?.op === OP.expBegin) this.code.splice(this.code.length - 2, 1);
        else this.emit(OP.expEnd);
      }
    }
    if (indexing > 0) this.emit(OP.push);
    else this.emitLoad(input);
    emitCall();
  }

  // Functions written in bytecode. They could be defined in jq, but then every step of an assignment would copy
  // the objects on its path; an `Allocator` remembers which objects this run made and may change in place.

  private handWritten(name: string, argCount: number, variables: number, body: Instruction[]): void {
    this.canDuplicate = true;
    const scope = this.newScope();
    const skip = this.reserve();
    const start = this.code.length;
    this.builtinScope.functions.push({ name, pc: start, argCount });
    this.code.push(instruction(OP.scope, scope.id, variables, argCount));
    for (const { op, a, b, value } of body) {
      const isVariable = op === OP.load || op === OP.store || op === OP.append || op === OP.forkLabel;
      const isJump = op === OP.fork || op === OP.jump || op === OP.jumpIfNot;
      this.code.push(
        isVariable ? instruction(op, scope.id, a) : instruction(op, isJump ? start + a : a, b, value),
      );
    }
    this.fillHere(skip, OP.jump);
  }

  /** `def _assign(p; $x): reduce path(p) as $q (.; setpath($q; $x));` */
  private compileAssign(): void {
    const [v, p, x, allocator, w, q] = [0, 1, 2, 3, 4, 5];
    this.handWritten('_assign', 2, 6, [
      instruction(OP.store, v),
      instruction(OP.store, p),
      instruction(OP.store, x),
      instruction(OP.load, v),
      instruction(OP.expBegin),
      instruction(OP.load, x),
      instruction(OP.callClosure),
      instruction(OP.store, x),
      instruction(OP.expEnd),
      instruction(OP.push),
      instruction(OP.native, 0, 0, NEW_ALLOCATOR),
      instruction(OP.store, allocator),
      instruction(OP.load, v),
      instruction(OP.fork, 30),
      instruction(OP.dup),
      instruction(OP.store, w),
      instruction(OP.pathBegin),
      instruction(OP.load, p),
      instruction(OP.callClosure),
      instruction(OP.load, w),
      instruction(OP.pathEnd),
      instruction(OP.store, q),
      instruction(OP.load, allocator),
      instruction(OP.load, x),
      instruction(OP.load, q),
      instruction(OP.load, w),
      instruction(OP.native, 0, 0, SET_PATH),
      instruction(OP.store, w),
      instruction(OP.backtrack),
      instruction(OP.pop), // 30: no more paths
      instruction(OP.load, w),
      instruction(OP.ret),
    ]);
  }

  /**
   * `_modify(p; f)` is `p |= f`: for each path of `p`, sets the first output of `f` there. Paths for which `f`
   * has no output are collected and deleted at the end.
   */
  private compileModify(): void {
    const [v, p, f, deleted, allocator, label] = [0, 1, 2, 3, 4, 5];
    this.handWritten('_modify', 2, 6, [
      instruction(OP.store, v),
      instruction(OP.store, p),
      instruction(OP.store, f),
      instruction(OP.push, 0, 0, []),
      instruction(OP.store, deleted),
      instruction(OP.push),
      instruction(OP.native, 0, 0, NEW_ALLOCATOR),
      instruction(OP.store, allocator),
      instruction(OP.load, v),
      instruction(OP.fork, 39),
      instruction(OP.pathBegin),
      instruction(OP.load, p),
      instruction(OP.callClosure),
      instruction(OP.load, v),
      instruction(OP.pathEnd),
      instruction(OP.store, p),
      instruction(OP.forkLabel, label),
      instruction(OP.load, v),
      instruction(OP.fork, 36),
      instruction(OP.pop),
      instruction(OP.load, allocator),
      instruction(OP.load, p),
      instruction(OP.load, v),
      instruction(OP.native, 0, 0, { run: native('getpath').run, argCount: 1, path: 'getpath' }),
      instruction(OP.load, f),
      instruction(OP.callClosure),
      instruction(OP.load, p),
      instruction(OP.load, v),
      instruction(OP.native, 0, 0, SET_PATH),
      instruction(OP.store, v),
      instruction(OP.load, v),
      instruction(OP.fork, 34),
      instruction(OP.jump, 38),
      instruction(OP.load, label), // 34: leave after the first output of f
      instruction(OP.native, 0, 0, breakCall('')),
      instruction(OP.load, p), // 36: f had no output
      instruction(OP.append, deleted),
      instruction(OP.backtrack), // 38
      instruction(OP.pop), // 39: no more paths
      instruction(OP.load, allocator),
      instruction(OP.load, deleted),
      instruction(OP.load, v),
      instruction(OP.native, 0, 0, DELETE_PATHS),
      instruction(OP.ret),
    ]);
  }

  /** `def _last(g): reduce g as $x (empty; $x);`, which jq cannot express without boxing. */
  private compileLast(): void {
    const [v, g, isEmpty] = [0, 1, 2];
    this.handWritten('_last', 1, 3, [
      instruction(OP.store, v),
      instruction(OP.store, g),
      instruction(OP.push, 0, 0, true),
      instruction(OP.store, isEmpty),
      instruction(OP.load, v),
      instruction(OP.fork, 13),
      instruction(OP.load, g),
      instruction(OP.callClosure),
      instruction(OP.store, v),
      instruction(OP.push, 0, 0, false),
      instruction(OP.store, isEmpty),
      instruction(OP.backtrack),
      instruction(OP.pop), // 13: no more outputs
      instruction(OP.load, isEmpty),
      instruction(OP.jumpIfNot, 17),
      instruction(OP.backtrack),
      instruction(OP.load, v), // 17
      instruction(OP.ret),
    ]);
  }

  // Optimization.

  /** Turns self-calls in tail position into jumps, so that `repeat` and `recurse` run in constant space. */
  private optimizeTailCalls(): void {
    const { code } = this;
    const open: number[] = [];
    /** Functions without parameters, and whether they also have no variables. */
    const functions = new Map<number, boolean>();
    for (const [i, current] of code.entries()) {
      if (current.op === OP.scope) {
        open.push(i);
        if ((current.value ?? 0) === 0) functions.set(i, current.b === 0);
      } else if (current.op === OP.ret) {
        if (open.length === 0) return;
        open.pop();
      } else if (current.op === OP.call) {
        const start = open[open.length - 1];
        const canJump = functions.get(current.a);
        if (start !== current.a || canJump === undefined || !this.returnsAt(i + 1)) continue;
        if (canJump) {
          current.op = OP.jump;
          current.a = start + 1;
        } else {
          current.op = OP.callRec;
        }
      }
    }
  }

  /** True when execution from `pc` reaches the end of the function without doing anything. */
  private returnsAt(pc: number): boolean {
    let next = this.code[pc];
    while (next?.op === OP.jump) next = this.code[next.a];
    return next?.op === OP.ret;
  }

  private optimizeInstructions(): void {
    const { code } = this;
    let next: Instruction | undefined;
    for (let i = code.length - 1; i >= 0; i--) {
      const current = code[i] as Instruction;
      if (current.op === OP.push || current.op === OP.dup || current.op === OP.load) {
        if (next?.op === OP.pop) {
          current.op = OP.nop;
          next.op = OP.nop;
        } else if (next?.op === OP.const) {
          current.op = OP.nop;
          next.op = OP.push;
        }
      } else if (current.op === OP.jump || current.op === OP.jumpIfNot) {
        const target = code[current.a];
        if (current.a - 1 === i) current.op = OP.nop;
        else if (target?.op === OP.jump) current.a = target.a;
      }
      next = current;
    }
  }
}

const toBoolean = (query: Query): Query =>
  termQuery({ kind: 'if', cond: query, consequent: TRUE, elifs: [], alternate: FALSE });

const isPathCall = ({ defs, body }: Query): boolean =>
  defs.length === 0 &&
  body.kind === 'term' &&
  body.term.base.kind === 'func' &&
  body.term.base.name === 'path';

/** The list `builtins` returns: every public function as `name/arity`. */
function builtinNames(): string[] {
  const names: [name: string, arity: number][] = [];
  for (const defs of builtinDefinitions().values()) {
    for (const def of defs) names.push([def.name, def.params.length]);
  }
  for (const [name, { argCounts }] of NATIVE_FUNCTIONS) {
    for (const count of argCounts) names.push([name, count]);
  }
  return names
    .filter(([name]) => !name.startsWith('_'))
    .sort(([a, m], [b, n]) => (a === b ? m - n : a < b ? -1 : 1))
    .map(([name, arity]) => `${name}/${arity}`);
}

/** Compiles a parsed program; throws a `JqError` with reason `compile`. */
export const compileProgram = (program: Program): Bytecode => new Compiler().compile(program);
