/**
 * Compiler from syntax tree to register-machine code: a port of gopher-lua's `compile.go`.
 *
 * It keeps the register allocation and the instruction selection of the original, because scripts can observe them.
 * For example `a, b = b, a` on two locals gives both the same value, and `x + f()` reads a captured local `x` after
 * the call. Comments mark such places.
 */

import type { Call, Expr, FunctionExpr, IfStmt, Index, Name, Stmt } from './ast.ts';
import { LuaSyntaxError } from './lexer.ts';
import { goPow, luaModulo } from './number.ts';
import * as code from './opcodes.ts';
import { OP } from './opcodes.ts';
import type { FunctionProto, LocalInfo, LuaValue } from './value.ts';

const MAX_REGISTERS = 200;
const NO_REGISTER = code.MAX_A + 1;
const NO_LABEL = 0;

/** Where the value of an expression should go. */
interface Context {
  type: 'global' | 'upvalue' | 'local' | 'table' | 'vararg' | 'method' | 'none';
  register: number;
  /** Results wanted minus one; -1 for none and -2 for all. */
  results: number;
}

const NONE = (results: number): Context => ({ type: 'none', register: NO_REGISTER, results });
const DISCARD = NONE(-1);
const ONE = NONE(0);
const ALL = NONE(-2);
const METHOD: Context = { type: 'method', register: NO_REGISTER, results: 0 };

interface AssignTarget {
  context: Context;
  key: number;
  value: number;
  isStringKey: boolean;
  needsMove: boolean;
}

interface Label {
  id: number;
  name: string;
  pc: number;
  line: number;
  activeLocals: number;
}

interface Block {
  names: string[];
  /** Register of the first name. */
  offset: number;
  breakLabel: number;
  parent: Block | null;
  hasCapturedLocal: boolean;
  lastLine: number;
  labels: Map<string, Label>;
  firstGoto: number;
}

/** Labels of a logical expression that is used as a value. */
interface ValueLabels {
  onTrue: number;
  onFalse: number;
  end: number;
  used: boolean;
}

interface Registers {
  next: number;
}

const newBlock = (offset: number, breakLabel: number, parent: Block | null, lastLine = 0, firstGoto = 0) => ({
  names: [],
  offset,
  breakLabel,
  parent,
  hasCapturedLocal: false,
  lastLine,
  labels: new Map<string, Label>(),
  firstGoto,
});

const isOpenResult = (expr: Expr): boolean =>
  (expr.kind === 'call' || expr.kind === 'vararg') && !expr.single;
const targetRegister = (context: Context, register: number): number =>
  context.type !== 'local' || context.register === NO_REGISTER ? register : context.register;
const mustMove = (context: Context, register: number): boolean =>
  context.type === 'local' && context.register !== NO_REGISTER && context.register !== register;
const lastLineOf = (node: { line: number; lastLine?: number }): number => node.lastLine || node.line;

/** Compiles a parsed chunk. Throws a {@link LuaSyntaxError}. */
export function compile(chunk: Stmt[], name: string): FunctionProto {
  const last = chunk.at(-1);
  const main: FunctionExpr = {
    kind: 'function',
    line: 0,
    lastLine: last === undefined ? 0 : lastLineOf(last) + 1,
    params: [],
    isVararg: true,
    body: chunk,
  };
  const compiler = new FunctionCompiler(name, null, main);
  compiler.compile(main, ONE);
  return compiler.proto;
}

const interned: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
/** Returns a string with the same content that V8 can compare by address, as it does for property names. */
function intern(text: string): string {
  if (text.length > 64) {
    return text;
  }
  interned[text] = undefined;
  const [key] = Object.keys(interned);
  delete interned[text];
  return key ?? text;
}

class FunctionCompiler {
  readonly proto: FunctionProto;
  readonly upvalues: string[] = [];
  private readonly parent: FunctionCompiler | null;
  private block: Block;
  private readonly instructions: number[] = [];
  private readonly lines: number[] = [];
  private readonly constants = new Map<LuaValue, number>();
  private registerTop = 0;
  private nextLabel = 1;
  private readonly labelPcs = new Map<number, number>();
  private gotoCount = 0;
  private readonly pendingGotos = new Map<number, Label>();

  constructor(sourceName: string, parent: FunctionCompiler | null, func: FunctionExpr) {
    this.parent = parent;
    this.block = newBlock(0, NO_LABEL, null);
    this.proto = {
      sourceName,
      lineDefined: func.line,
      lastLineDefined: lastLineOf(func),
      numUpvalues: 0,
      numParameters: func.params.length,
      isVararg: func.isVararg,
      needsArg: func.isVararg,
      numUsedRegisters: 0,
      frameSize: 0,
      clearsRegisters: false,
      code: new Int32Array(),
      constants: [],
      prototypes: [],
      lines: new Int32Array(),
      locals: [],
      callNames: new Map(),
      upvalueNames: this.upvalues,
      cache: new Int32Array(),
    };
  }

  compile(func: FunctionExpr, context: Context): void {
    const { proto } = this;
    if (func.params.length > MAX_REGISTERS) {
      throw this.error(proto.lineDefined, 'register overflow');
    }
    if (context.type === 'method') {
      proto.numParameters++;
      this.declareLocal('self');
    }
    for (const name of func.params) {
      this.declareLocal(name);
    }
    if (func.isVararg && this.parent !== null) {
      this.declareLocal('arg');
    }
    this.statements(func.body, false);
    this.emit(OP.RETURN, 0, 1, 0, lastLineOf(func));
    this.endScope();
    this.checkGotos();
    proto.numUpvalues = this.upvalues.length;
    if (proto.numUpvalues > 255) {
      // gopher-lua stores the count in a byte and miscompiles such a function.
      throw this.error(proto.lineDefined, 'too many upvalues');
    }
    this.link();
    proto.code = Int32Array.from(this.instructions);
    proto.lines = Int32Array.from(this.lines);
    proto.cache = new Int32Array(this.instructions.length);
  }

  // --- instructions ---------------------------------------------------------------------------------------------

  private error(line: number, message: string): LuaSyntaxError {
    return new LuaSyntaxError(`compile error near line(${line}) ${this.proto.sourceName}: ${message}`);
  }

  private emit(op: number, a: number, b: number, c: number, line: number): void {
    this.instructions.push(code.encodeABC(op, a, b, c));
    this.lines.push(line);
  }

  private emitBx(op: number, a: number, bx: number, line: number): void {
    this.instructions.push(code.encodeABx(op, a, bx));
    this.lines.push(line);
  }

  /** Emits a jump. Its operand holds the label until {@link link} replaces it by a distance. */
  private jump(label: number, line: number): void {
    this.emitBx(OP.JMP, 0, label + code.MAX_SBX, line);
  }

  private get lastPc(): number {
    return this.instructions.length - 1;
  }

  private last(): number {
    return this.instructions.at(-1) ?? -1;
  }

  private pop(): void {
    this.instructions.pop();
    this.lines.pop();
  }

  private patch(pc: number, change: (inst: number, value: number) => number, value: number): void {
    this.instructions[pc] = change(this.instructions[pc]!, value);
  }

  private label(): number {
    return this.nextLabel++;
  }

  /** Places a label after the last instruction. */
  private place(label: number): void {
    this.labelPcs.set(label, this.lastPc);
  }

  private constant(value: LuaValue): number {
    const known = this.constants.get(value);
    if (known !== undefined && !Number.isNaN(value)) {
      return known;
    }
    const index = this.proto.constants.length;
    this.proto.constants.push(typeof value === 'string' ? intern(value) : value);
    this.constants.set(value, index);
    if (index > code.MAX_BX) {
      throw this.error(this.proto.lineDefined, 'too many constants');
    }
    return index;
  }

  /** Reuses the operand of a just emitted load as RK operand, so the load can be dropped. */
  private propagateConstantOrMove(registers: Registers, used: number): number {
    const last = this.last();
    if (code.argA(last) >= this.registerTop) {
      const op = code.opcodeOf(last);
      if (op === OP.LOADK && code.argBx(last) <= code.MAX_RK_INDEX) {
        this.pop();
        return code.argBx(last) | code.RK;
      }
      if (op === OP.MOVE) {
        this.pop();
        return code.argB(last);
      }
    }
    const register = registers.next;
    registers.next += used;
    return register;
  }

  private propagateMove(registers: Registers, used: number): number {
    const last = this.last();
    if (code.argA(last) >= this.registerTop && code.opcodeOf(last) === OP.MOVE) {
      this.pop();
      return code.argB(last);
    }
    const register = registers.next;
    registers.next += used;
    return register;
  }

  // --- scopes ---------------------------------------------------------------------------------------------------

  private setRegisterTop(top: number): void {
    if (top > MAX_REGISTERS) {
      throw this.error(this.proto.lineDefined, 'too many local variables');
    }
    this.registerTop = top;
  }

  private declareLocal(name: string): number {
    const register = this.block.offset + this.block.names.length;
    this.block.names.push(name);
    this.proto.locals.push({ name, startPc: this.lastPc + 1, endPc: 0 });
    this.setRegisterTop(this.registerTop + 1);
    return register;
  }

  private findLocal(name: string): { register: number; block: Block } | null {
    for (let block: Block | null = this.block; block !== null; block = block.parent) {
      const at = block.names.lastIndexOf(name);
      if (at >= 0) {
        return { register: at + block.offset, block };
      }
    }
    return null;
  }

  private localRegister(name: string): number {
    return this.findLocal(name)?.register ?? -1;
  }

  private upvalueIndex(name: string): number {
    const at = this.upvalues.lastIndexOf(name);
    return at >= 0 ? at : this.upvalues.push(name) - 1;
  }

  private kindOf(name: string): 'local' | 'upvalue' | 'global' {
    if (this.findLocal(name) !== null) {
      return 'local';
    }
    for (let outer = this.parent; outer !== null; outer = outer.parent) {
      if (outer.findLocal(name) !== null) {
        return 'upvalue';
      }
    }
    return 'global';
  }

  private countLocals(from: Block | null): number {
    let count = 0;
    for (let block = from; block !== null; block = block.parent) {
      count += block.names.length;
    }
    return count;
  }

  private enterBlock(breakLabel: number, lastLine: number): void {
    this.block = newBlock(this.registerTop, breakLabel, this.block, lastLine, this.gotoCount);
  }

  private closeUpvalues(): number {
    const { parent } = this.block;
    if (!this.block.hasCapturedLocal || parent === null) {
      return -1;
    }
    const first = parent.offset + parent.names.length;
    this.emit(OP.CLOSE, first, 0, 0, this.block.lastLine);
    return first;
  }

  private leaveBlock(): number {
    const closed = this.closeUpvalues();
    this.endScope();
    const parent = this.block.parent!;
    this.passGotosTo(parent);
    this.block = parent;
    this.setRegisterTop(parent.offset + parent.names.length);
    return closed;
  }

  private endScope(): void {
    const { offset, names } = this.block;
    for (let i = 0; i < names.length; i++) {
      // Indexed by register, not by variable, as in gopher-lua. Only the debug library sees it.
      const local: LocalInfo | undefined = this.proto.locals[offset + i];
      if (local !== undefined) {
        local.endPc = this.lastPc;
      }
    }
  }

  // --- goto -----------------------------------------------------------------------------------------------------

  private checkGotos(): void {
    for (const [index, pending] of this.pendingGotos) {
      if (index >= this.block.firstGoto) {
        throw this.error(
          this.proto.lastLineDefined,
          `no visible label '${pending.name}' for <goto> at line ${pending.line}`,
        );
      }
    }
  }

  private resolveGoto(from: Label, to: Label, index: number): void {
    if (from.activeLocals < to.activeLocals) {
      const local = this.block.names.at(-1) ?? '';
      throw this.error(
        to.line + 1,
        `<goto ${to.name}> at line ${from.line} jumps into the scope of local '${local}'`,
      );
    }
    this.patch(from.pc, code.withSbx, to.id);
    this.pendingGotos.delete(index);
  }

  private tryResolveGoto(block: Block, from: Label, index: number): void {
    const target = block.labels.get(from.name);
    if (target === undefined) {
      return;
    }
    if (from.activeLocals > target.activeLocals && block.hasCapturedLocal) {
      this.patch(from.pc - 1, code.withA, target.activeLocals);
    }
    this.resolveGoto(from, target, index);
  }

  private passGotosTo(parent: Block): void {
    const locals = this.countLocals(parent);
    for (let i = this.block.firstGoto; i < this.gotoCount; i++) {
      const pending = this.pendingGotos.get(i);
      if (pending === undefined) {
        continue;
      }
      if (pending.activeLocals > locals) {
        if (this.block.hasCapturedLocal) {
          this.patch(pending.pc - 1, code.withA, locals);
        }
        pending.activeLocals = locals;
      }
      this.tryResolveGoto(parent, pending, i);
    }
  }

  private labelStatement(name: string, line: number, isLast: boolean): void {
    const label: Label = {
      id: this.label(),
      name,
      pc: this.lastPc,
      line,
      activeLocals: this.countLocals(this.block),
    };
    const known = this.block.labels.get(name);
    if (known !== undefined) {
      throw this.error(line + 1, `label '${name}' already defined on line ${known.line}`);
    }
    this.block.labels.set(name, label);
    this.labelPcs.set(label.id, label.pc);
    if (isLast) {
      label.activeLocals = this.countLocals(this.block.parent);
    }
    for (let i = this.block.firstGoto; i <= this.gotoCount; i++) {
      const pending = this.pendingGotos.get(i);
      if (pending !== undefined && pending.name === name) {
        this.resolveGoto(pending, label, i);
      }
    }
  }

  private gotoStatement(name: string, line: number): void {
    this.emit(OP.CLOSE, 0, 0, 0, line);
    this.jump(NO_LABEL, line);
    const from: Label = { id: -1, name, pc: this.lastPc, line, activeLocals: this.countLocals(this.block) };
    this.pendingGotos.set(this.gotoCount, from);
    this.gotoCount++;
    this.tryResolveGoto(this.block, from, this.gotoCount - 1);
  }

  // --- statements -----------------------------------------------------------------------------------------------

  private statements(body: Stmt[], untilFollows: boolean): void {
    let lastReal = body.length - 1;
    while (lastReal >= 0 && body[lastReal]?.kind === 'label') {
      lastReal--;
    }
    for (const [i, statement] of body.entries()) {
      this.statement(statement, i >= lastReal && !untilFollows);
    }
  }

  private scopedStatements(body: Stmt[]): void {
    const last = body.at(-1);
    if (last === undefined) {
      return;
    }
    this.enterBlock(NO_LABEL, lastLineOf(last));
    this.statements(body, false);
    this.leaveBlock();
  }

  private statement(node: Stmt, isLast: boolean): void {
    switch (node.kind) {
      case 'assign':
        this.assignment(node.targets, node.values);
        break;
      case 'local':
        this.localStatement(node.names, node.values, node.line);
        break;
      case 'callstat':
        this.call(this.registerTop, node.call, DISCARD);
        break;
      case 'do':
        this.enterBlock(NO_LABEL, node.lastLine);
        this.statements(node.body, false);
        this.leaveBlock();
        break;
      case 'while':
        this.whileStatement(node.condition, node.body, lastLineOf(node));
        break;
      case 'repeat':
        this.repeatStatement(node.condition, node.body, lastLineOf(node));
        break;
      case 'if':
        this.ifStatement(node, 0);
        break;
      case 'numfor':
        this.numericFor(node);
        break;
      case 'genfor':
        this.genericFor(node);
        break;
      case 'funcdef':
        this.assignment([node.target], [node.func]);
        break;
      case 'methoddef':
        this.methodStatement(node.receiver, node.method, node.func);
        break;
      case 'return':
        this.returnStatement(node.values, node.line);
        break;
      case 'break':
        this.breakStatement(node.line);
        break;
      case 'label':
        this.labelStatement(node.name, node.line, isLast);
        break;
      case 'goto':
        this.gotoStatement(node.label, node.line);
        break;
    }
  }

  private assignment(targets: (Name | Index)[], values: Expr[]): void {
    const registers: Registers = { next: this.registerTop };
    const prepared = targets.map((target) => this.assignTarget(target, registers));
    let register = this.assignValues(targets, values, prepared, registers);
    for (let i = targets.length - 1; i >= 0; i--) {
      const target = targets[i]!;
      const { context, key, value, isStringKey, needsMove } = prepared[i]!;
      if (target.kind === 'index') {
        const op = isStringKey ? OP.SETTABLEKS : OP.SETTABLE;
        this.emit(op, context.register, key, value, target.line);
        if ((value & code.RK) === 0) {
          register--;
        }
      } else if (context.type === 'local') {
        if (needsMove) {
          this.emit(OP.MOVE, this.localRegister(target.name), register, 0, target.line);
          register--;
        }
      } else {
        if (context.type === 'global') {
          this.emitBx(OP.SETGLOBAL, register, this.constant(target.name), target.line);
        } else {
          this.emit(OP.SETUPVAL, register, this.upvalueIndex(target.name), 0, target.line);
        }
        register--;
      }
    }
  }

  private assignTarget(target: Name | Index, registers: Registers): AssignTarget {
    const result: AssignTarget = {
      context: { type: 'table', register: NO_REGISTER, results: 0 },
      key: 0,
      value: 0,
      isStringKey: false,
      needsMove: false,
    };
    if (target.kind === 'ident') {
      result.context.type = this.kindOf(target.name);
      if (result.context.type === 'global') {
        this.constant(target.name);
      } else if (result.context.type === 'upvalue') {
        this.upvalueIndex(target.name);
      } else {
        result.context.register = this.localRegister(target.name);
      }
      return result;
    }
    result.context.register = this.operand(target.object, registers);
    result.key = registers.next;
    registers.next += this.expression(registers.next, target.key, ONE);
    result.isStringKey = target.key.kind === 'string';
    return result;
  }

  /**
   * Evaluates the right side. A value for a local goes directly into its register, before the remaining values are
   * evaluated; that is why swapping two locals does not work in gopher-lua.
   */
  private assignValues(
    targets: (Name | Index)[],
    values: Expr[],
    prepared: AssignTarget[],
    registers: Registers,
  ): number {
    let assigned = 0;
    while (assigned < targets.length) {
      const target = prepared[assigned]!;
      const given = values[assigned];
      if (given !== undefined && isOpenResult(given) && values.length - assigned - 1 <= 0) {
        const first = registers.next;
        const used = this.expression(first, given, NONE(targets.length - assigned - 1));
        registers.next += used;
        for (let i = assigned; i < assigned + used; i++) {
          const open = prepared[i]!;
          open.needsMove = true;
          if (open.context.type === 'table') {
            open.value = first + (i - assigned);
          }
        }
        assigned = targets.length;
        break;
      }
      const value = given ?? { kind: 'nil', line: targets[assigned]!.line };
      const register = registers.next;
      const used = this.expression(register, value, target.context);
      if (target.context.type === 'table') {
        if (value.kind !== 'logical') {
          target.value = this.propagateConstantOrMove(registers, used);
        } else {
          target.value = register;
          registers.next += used;
        }
      } else {
        target.needsMove = used !== 0;
        registers.next += used;
      }
      assigned++;
    }
    const last = registers.next - 1;
    for (let i = assigned; i < values.length; i++) {
      registers.next += this.expression(registers.next, values[i]!, i === values.length - 1 ? DISCARD : ONE);
    }
    return last;
  }

  private localStatement(names: string[], values: Expr[], line: number): void {
    const register = this.registerTop;
    const [name] = names;
    if (name !== undefined && names.length === 1 && values.length === 1 && values[0]?.kind === 'function') {
      // The function can refer to itself.
      this.declareLocal(name);
      this.loadLocals(names, values, register, 1, line);
      return;
    }
    this.loadLocals(names, values, register, names.length, line);
    for (const local of names) {
      this.declareLocal(local);
    }
  }

  private loadLocals(names: string[], values: Expr[], first: number, count: number, line: number): void {
    let register = first;
    let assigned = 0;
    while (assigned < names.length && assigned < values.length) {
      const value = values[assigned]!;
      if (isOpenResult(value) && values.length - assigned - 1 <= 0) {
        const wanted = count - assigned;
        this.expression(register, value, { type: 'vararg', register, results: wanted - 1 });
        register += wanted;
        assigned = names.length;
      } else {
        this.expression(register, value, { type: 'local', register, results: 0 });
        register++;
        assigned++;
      }
    }
    if (names.length > assigned) {
      const last = register + names.length - assigned - 1;
      this.emit(OP.LOADNIL, register, last, 0, line);
      register = last;
    }
    for (let i = assigned; i < values.length; i++) {
      const results = i === values.length - 1 ? -1 : 0;
      register += this.expression(register, values[i]!, { type: 'none', register, results });
    }
  }

  private returnStatement(values: Expr[], line: number): void {
    const first = this.registerTop;
    const [single] = values;
    if (values.length === 1 && single?.kind === 'ident') {
      const local = this.localRegister(single.name);
      if (local >= 0) {
        this.emit(OP.RETURN, local, 2, 0, line);
        return;
      }
    }
    if (values.length === 1 && single?.kind === 'call') {
      this.expression(first, single, single.single ? ONE : ALL);
      if (!single.single) {
        this.patch(this.lastPc, code.withOpcode, OP.TAILCALL);
      }
      this.emit(OP.RETURN, first, 0, 0, line);
      return;
    }
    let register = first;
    let isOpen = false;
    for (const [i, value] of values.entries()) {
      if (i === values.length - 1 && isOpenResult(value)) {
        this.expression(register, value, ALL);
        isOpen = true;
      } else {
        register += this.expression(register, value, ONE);
      }
    }
    this.emit(OP.RETURN, first, isOpen ? 0 : register - first + 1, 0, line);
  }

  private ifStatement(node: IfStmt, index: number): void {
    const { line, condition, body } = node.branches[index]!;
    const thenLabel = this.label();
    const elseLabel = this.label();
    const endLabel = this.label();
    this.condition(this.registerTop, condition, thenLabel, elseLabel, false);
    this.place(thenLabel);
    this.scopedStatements(body);
    const next = node.branches[index + 1];
    if (next === undefined && node.otherwise.length === 0) {
      this.place(elseLabel);
      return;
    }
    this.jump(endLabel, line);
    this.place(elseLabel);
    if (next === undefined) {
      this.scopedStatements(node.otherwise);
    } else {
      this.enterBlock(NO_LABEL, next.line);
      this.ifStatement(node, index + 1);
      this.leaveBlock();
    }
    this.place(endLabel);
  }

  private condition(
    register: number,
    expr: Expr,
    thenLabel: number,
    elseLabel: number,
    hasNext: boolean,
  ): void {
    const flip = hasNext ? 1 : 0;
    const target = hasNext ? thenLabel : elseLabel;
    switch (expr.kind) {
      case 'false':
      case 'nil':
        if (!hasNext) {
          this.jump(elseLabel, expr.line);
          return;
        }
        break;
      case 'true':
      case 'number':
      case 'string':
        if (!hasNext) {
          return;
        }
        break;
      case 'not':
        this.condition(register, expr.operand, elseLabel, thenLabel, !hasNext);
        return;
      case 'logical': {
        const next = this.label();
        if (expr.operator === 'and') {
          this.condition(register, expr.left, next, elseLabel, false);
        } else {
          this.condition(register, expr.left, thenLabel, next, true);
        }
        this.place(next);
        this.condition(register, expr.right, thenLabel, elseLabel, hasNext);
        return;
      }
      case 'relational':
        this.comparison(register, expr, flip, target);
        return;
      default:
        break;
    }
    const value = this.moveOperand(expr, { next: register });
    this.emit(OP.TEST, value, 0, flip, expr.line);
    this.jump(target, expr.line);
  }

  private whileStatement(condition: Expr, body: Stmt[], lastLine: number): void {
    const thenLabel = this.label();
    const elseLabel = this.label();
    const conditionLabel = this.label();
    this.place(conditionLabel);
    this.condition(this.registerTop, condition, thenLabel, elseLabel, false);
    this.place(thenLabel);
    this.enterBlock(elseLabel, lastLine);
    this.statements(body, false);
    this.closeUpvalues();
    this.jump(conditionLabel, lastLine);
    this.leaveBlock();
    this.place(elseLabel);
  }

  private repeatStatement(condition: Expr, body: Stmt[], lastLine: number): void {
    const startLabel = this.label();
    const thenLabel = this.label();
    const elseLabel = this.label();
    this.place(startLabel);
    this.place(elseLabel);
    this.enterBlock(thenLabel, lastLine);
    this.statements(body, true);
    this.condition(this.registerTop, condition, thenLabel, elseLabel, false);
    this.place(thenLabel);
    const closed = this.leaveBlock();
    if (closed > -1) {
      const end = this.label();
      this.jump(end, lastLine);
      this.place(elseLabel);
      this.emit(OP.CLOSE, closed, 0, 0, lastLine);
      this.jump(startLabel, lastLine);
      this.place(end);
    }
  }

  private breakStatement(line: number): void {
    for (let block: Block | null = this.block; block !== null; block = block.parent) {
      if (block.breakLabel !== NO_LABEL) {
        if (block.hasCapturedLocal && block.parent !== null) {
          this.emit(OP.CLOSE, block.parent.offset + block.parent.names.length, 0, 0, line);
        }
        this.jump(block.breakLabel, line);
        return;
      }
    }
    throw this.error(line, 'no loop to break');
  }

  private methodStatement(receiver: Name | Index, method: string, func: FunctionExpr): void {
    const registers: Registers = { next: this.registerTop };
    const table = this.operand(receiver, registers);
    const key = this.constantOperand(method, registers, func.line);
    this.expression(registers.next, func, METHOD);
    this.emit(OP.SETTABLE, table, key, registers.next, receiver.line);
  }

  private numericFor(node: Extract<Stmt, { kind: 'numfor' }>): void {
    const endLabel = this.label();
    this.enterBlock(endLabel, node.lastLine);
    const step: Expr = node.step ?? { kind: 'number', line: node.init.line, value: 1 };
    const index = this.loopControl('(for index)', node.init);
    this.loopControl('(for limit)', node.limit);
    this.loopControl('(for step)', step);
    this.emitBx(OP.FORPREP, index, code.MAX_SBX, node.line);
    this.declareLocal(node.name);
    const bodyPc = this.lastPc;
    this.statements(node.body, false);
    this.leaveBlock();
    const loopPc = this.lastPc;
    this.emitBx(OP.FORLOOP, index, bodyPc - (loopPc + 1) + code.MAX_SBX, node.line);
    this.place(endLabel);
    this.patch(bodyPc, code.withSbx, loopPc - bodyPc);
  }

  private loopControl(name: string, value: Expr): number {
    const register = this.registerTop;
    const local = this.declareLocal(name);
    this.expression(register, value, { type: 'local', register: local, results: 0 });
    return local;
  }

  private genericFor(node: Extract<Stmt, { kind: 'genfor' }>): void {
    const endLabel = this.label();
    const bodyLabel = this.label();
    const loopLabel = this.label();
    this.enterBlock(endLabel, node.lastLine);
    const generator = this.declareLocal('(for generator)');
    this.declareLocal('(for state)');
    this.declareLocal('(for control)');
    this.loadLocals(node.names, node.values, this.registerTop - 3, 3, node.line);
    const isOpen = isOpenResult(node.values.at(-1)!);
    const loaded =
      isOpen && node.values.length <= node.names.length ? 3 : node.values.length - (isOpen ? 1 : 0);
    if (Math.max(loaded, node.names.length) < 3) {
      // In `for k, v in next, t do` nothing sets the control variable; it has whatever is left in the register.
      this.proto.clearsRegisters = true;
    }
    this.jump(loopLabel, node.line);
    for (const name of node.names) {
      this.declareLocal(name);
    }
    this.place(bodyLabel);
    this.statements(node.body, false);
    this.leaveBlock();
    this.place(loopLabel);
    this.emit(OP.TFORLOOP, generator, 0, node.names.length, node.line);
    this.jump(bodyLabel, node.line);
    this.place(endLabel);
  }

  // --- expressions ----------------------------------------------------------------------------------------------

  /** Compiles an operand that may stay a constant or a local register. */
  private operand(expr: Expr, registers: Registers): number {
    const used = this.expression(registers.next, expr, ONE);
    if (expr.kind !== 'logical') {
      return this.propagateConstantOrMove(registers, used);
    }
    const register = registers.next;
    registers.next += used;
    return register;
  }

  /** Compiles an operand that may stay a local register. */
  private moveOperand(expr: Expr, registers: Registers): number {
    const used = this.expression(registers.next, expr, ONE);
    if (expr.kind !== 'logical') {
      return this.propagateMove(registers, used);
    }
    const register = registers.next;
    registers.next += used;
    return register;
  }

  private constantOperand(value: string, registers: Registers, line: number): number {
    const index = this.constant(value);
    if (index <= code.MAX_RK_INDEX) {
      return index | code.RK;
    }
    const register = registers.next++;
    this.emitBx(OP.LOADK, register, index, line);
    return register;
  }

  /** Compiles an expression and returns how many registers, starting at `register`, it occupies. */
  private expression(register: number, expr: Expr, context: Context): number {
    const target = targetRegister(context, register);
    const used = target < register ? 0 : 1;
    const { line } = expr;
    switch (expr.kind) {
      case 'string':
      case 'number':
        this.emitBx(OP.LOADK, target, this.constant(expr.value), line);
        return used;
      case 'nil':
        this.emit(OP.LOADNIL, target, target, 0, line);
        return used;
      case 'false':
        this.emit(OP.LOADBOOL, target, 0, 0, line);
        return used;
      case 'true':
        this.emit(OP.LOADBOOL, target, 1, 0, line);
        return used;
      case 'ident':
        this.variable(target, expr.name, line);
        return used;
      case 'vararg':
        return this.vararg(register, target, context, line);
      case 'index': {
        const registers: Registers = { next: register };
        const object = this.moveOperand(expr.object, registers);
        const key = this.operand(expr.key, registers);
        this.emit(expr.key.kind === 'string' ? OP.GETTABLEKS : OP.GETTABLE, target, object, key, line);
        return used;
      }
      case 'table':
        this.table(register, expr, context);
        return 1;
      case 'arithmetic':
        this.arithmetic(register, expr, context);
        return used;
      case 'concat':
        this.concatenation(register, expr, context);
        return used;
      case 'minus':
      case 'not':
      case 'length':
        this.unary(register, expr, context);
        return used;
      case 'relational': {
        const onTrue = this.label();
        this.comparison(register, expr, 1, onTrue);
        this.emit(OP.LOADBOOL, target, 0, 1, line);
        this.place(onTrue);
        this.emit(OP.LOADBOOL, target, 1, 0, line);
        return used;
      }
      case 'logical':
        this.logical(register, expr, context);
        return used;
      case 'call':
        return this.call(register, expr, context);
      case 'function':
        this.closure(target, expr, context);
        return used;
    }
  }

  private variable(target: number, name: string, line: number): void {
    switch (this.kindOf(name)) {
      case 'global':
        this.emitBx(OP.GETGLOBAL, target, this.constant(name), line);
        break;
      case 'upvalue':
        this.emit(OP.GETUPVAL, target, this.upvalueIndex(name), 0, line);
        break;
      case 'local':
        this.emit(OP.MOVE, target, this.localRegister(name), 0, line);
        break;
    }
  }

  private vararg(register: number, target: number, { results }: Context, line: number): number {
    if (!this.proto.isVararg) {
      throw this.error(line, "cannot use '...' outside a vararg function");
    }
    this.proto.needsArg = false;
    this.emit(OP.VARARG, target, 2 + results, 0, line);
    if (this.registerTop > target + 2 + results || results < -1) {
      return 0;
    }
    return target + 1 + results - register;
  }

  private closure(target: number, expr: FunctionExpr, context: Context): void {
    const inner = new FunctionCompiler(this.proto.sourceName, this, expr);
    inner.compile(expr, context);
    this.emitBx(OP.CLOSURE, target, this.proto.prototypes.length, expr.line);
    this.proto.prototypes.push(inner.proto);
    // One pseudo-instruction per upvalue tells where the closure finds it.
    for (const name of inner.upvalues) {
      const local = this.findLocal(name);
      if (local !== null) {
        this.emit(OP.MOVE, 0, local.register, 0, expr.line);
        local.block.hasCapturedLocal = true;
      } else {
        this.emit(OP.GETUPVAL, 0, this.upvalueIndex(name), 0, expr.line);
      }
    }
  }

  private table(register: number, expr: Extract<Expr, { kind: 'table' }>, context: Context): void {
    this.emit(OP.NEWTABLE, register, 0, 0, expr.line);
    const first = register + 1;
    const registers: Registers = { next: first };
    let arrayCount = 0;
    for (const [i, field] of expr.fields.entries()) {
      const isLast = i === expr.fields.length - 1;
      const isOpen = isLast && isOpenResult(field.value);
      let lastOpen = false;
      let openCount = 0;
      if (field.key === null) {
        registers.next += this.expression(registers.next, field.value, isOpen ? ALL : ONE);
        if (isOpen) {
          lastOpen = true;
        } else {
          arrayCount++;
        }
      } else {
        const saved = registers.next;
        const key = this.operand(field.key, registers);
        // The register after the last result. SETLIST below counts from it when the value is a call.
        openCount = registers.next - register;
        const value = this.operand(field.value, registers);
        const op = field.key.kind === 'string' ? OP.SETTABLEKS : OP.SETTABLE;
        this.emit(op, register, key, value, expr.line);
        registers.next = saved;
      }
      const pending = arrayCount % code.FIELDS_PER_FLUSH;
      if ((arrayCount !== 0 && (pending === 0 || isLast)) || lastOpen) {
        registers.next = first;
        const block = Math.trunc((arrayCount - 1) / code.FIELDS_PER_FLUSH) + 1;
        const { line } = field.key ?? field.value;
        if (block > code.MAX_C) {
          // gopher-lua writes a wrong block number here and overwrites earlier elements.
          throw this.error(line, 'too many items in a table constructor');
        }
        // gopher-lua treats a call as the last value of {1, 2, k = f()} like an open result of an array element,
        // and also stores the registers of the key and the value as elements: here t[3] = f().
        const count = isOpen ? openCount : pending || code.FIELDS_PER_FLUSH;
        this.emit(OP.SETLIST, register, count, block, line);
      }
    }
    if (mustMove(context, register)) {
      this.emit(OP.MOVE, context.register, register, 0, expr.line);
    }
  }

  private arithmetic(register: number, expr: Extract<Expr, { kind: 'arithmetic' }>, context: Context): void {
    const constant = foldConstant(expr);
    const target = targetRegister(context, register);
    if (constant !== undefined) {
      this.emitBx(OP.LOADK, target, this.constant(constant), expr.line);
      return;
    }
    const registers: Registers = { next: register };
    // A local operand is read by the instruction itself, so after calls made by the right operand.
    const left = this.operand(expr.left, registers);
    const right = this.operand(expr.right, registers);
    this.emit(ARITHMETIC[expr.operator], target, left, right, expr.line);
  }

  private concatenation(register: number, expr: Extract<Expr, { kind: 'concat' }>, context: Context): void {
    let count = 1;
    for (let rest = expr.right; rest.kind === 'concat'; rest = rest.right) {
      count++;
    }
    const next = register + this.expression(register, expr.left, ONE);
    this.expression(next, expr.right, ONE);
    // The nested concatenation left its operands in the following registers; one instruction joins them all.
    while (this.lastPc > 0 && code.opcodeOf(this.last()) === OP.CONCAT) {
      this.pop();
    }
    this.emit(OP.CONCAT, targetRegister(context, register), register, register + count, expr.line);
  }

  private unary(
    register: number,
    expr: Extract<Expr, { kind: 'minus' | 'not' | 'length' }>,
    context: Context,
  ): void {
    const target = targetRegister(context, register);
    if (expr.kind === 'minus') {
      const constant = foldConstant(expr);
      if (constant !== undefined) {
        this.emitBx(OP.LOADK, target, this.constant(constant), expr.line);
        return;
      }
    } else if (expr.kind === 'not') {
      const { kind } = expr.operand;
      if (kind === 'true' || kind === 'false' || kind === 'nil') {
        this.emit(OP.LOADBOOL, target, kind === 'true' ? 0 : 1, 0, expr.line);
        return;
      }
    }
    const operand = this.moveOperand(expr.operand, { next: register });
    const op = expr.kind === 'minus' ? OP.UNM : expr.kind === 'not' ? OP.NOT : OP.LEN;
    this.emit(op, target, operand, 0, expr.line);
  }

  private comparison(
    register: number,
    expr: Extract<Expr, { kind: 'relational' }>,
    flip: number,
    label: number,
  ): void {
    const registers: Registers = { next: register };
    const left = this.operand(expr.left, registers);
    const right = this.operand(expr.right, registers);
    switch (expr.operator) {
      case '<':
        this.emit(OP.LT, flip, left, right, expr.line);
        break;
      case '>':
        this.emit(OP.LT, flip, right, left, expr.line);
        break;
      case '<=':
        this.emit(OP.LE, flip, left, right, expr.line);
        break;
      case '>=':
        this.emit(OP.LE, flip, right, left, expr.line);
        break;
      case '==':
        this.emit(OP.EQ, flip, left, right, expr.line);
        break;
      case '~=':
        this.emit(OP.EQ, 1 ^ flip, left, right, expr.line);
        break;
    }
    this.jump(label, expr.line);
  }

  private logical(register: number, expr: Extract<Expr, { kind: 'logical' }>, context: Context): void {
    const target = targetRegister(context, register);
    const end = this.label();
    const labels: ValueLabels = { onTrue: this.label(), onFalse: this.label(), end, used: false };
    const next = this.label();
    if (expr.operator === 'and') {
      this.logicalOperand(register, expr.left, context, next, end, false, labels);
    } else {
      this.logicalOperand(register, expr.left, context, end, next, true, labels);
    }
    this.place(next);
    this.logicalOperand(register, expr.right, context, end, end, false, labels);
    if (labels.used) {
      this.place(labels.onFalse);
      this.emit(OP.LOADBOOL, target, 0, 1, expr.line);
      this.place(labels.onTrue);
      this.emit(OP.LOADBOOL, target, 1, 0, expr.line);
    }
    const last = this.last();
    if (code.opcodeOf(last) === OP.JMP && code.argSbx(last) === end) {
      this.pop();
    }
    this.place(end);
  }

  private logicalOperand(
    register: number,
    expr: Expr,
    context: Context,
    thenLabel: number,
    elseLabel: number,
    hasNext: boolean,
    labels: ValueLabels,
  ): void {
    const { line } = expr;
    switch (expr.kind) {
      case 'false':
        labels.used ||= elseLabel === labels.end;
        this.jump(elseLabel === labels.end ? labels.onFalse : elseLabel, line);
        return;
      case 'true':
        labels.used ||= thenLabel === labels.end;
        this.jump(thenLabel === labels.end ? labels.onTrue : thenLabel, line);
        return;
      case 'nil':
        if (elseLabel === labels.end) {
          this.expression(register, expr, context);
        }
        this.jump(elseLabel, line);
        return;
      case 'number':
      case 'string':
        if (thenLabel === labels.end) {
          this.expression(register, expr, context);
        }
        this.jump(thenLabel, line);
        return;
      case 'logical': {
        const next = this.label();
        if (expr.operator === 'and') {
          this.logicalOperand(register, expr.left, context, next, elseLabel, false, labels);
        } else {
          this.logicalOperand(register, expr.left, context, thenLabel, next, true, labels);
        }
        this.place(next);
        this.logicalOperand(register, expr.right, context, thenLabel, elseLabel, hasNext, labels);
        return;
      }
      case 'relational': {
        let flip = hasNext ? 1 : 0;
        let target = hasNext ? thenLabel : elseLabel;
        if (thenLabel === elseLabel) {
          flip ^= 1;
          target = labels.onTrue;
          labels.used = true;
        } else if (thenLabel === labels.end) {
          target = labels.onTrue;
          labels.used = true;
        } else if (elseLabel === labels.end) {
          target = labels.onFalse;
          labels.used = true;
        }
        this.comparison(register, expr, flip, target);
        return;
      }
      default:
        this.logicalLeaf(register, expr, context, thenLabel, elseLabel, hasNext, labels.end);
    }
  }

  private logicalLeaf(
    register: number,
    expr: Expr,
    context: Context,
    thenLabel: number,
    elseLabel: number,
    hasNext: boolean,
    end: number,
  ): void {
    const { line } = expr;
    const flip = hasNext ? 1 : 0;
    const target = targetRegister(context, register);
    const isLastAnd = elseLabel === end && thenLabel !== elseLabel;
    const isLastOr = thenLabel === end && hasNext;
    if (expr.kind === 'ident' && (isLastAnd || isLastOr) && this.kindOf(expr.name) === 'local') {
      const local = this.localRegister(expr.name);
      this.emit(target === local ? OP.TEST : OP.TESTSET, target, local, flip, line);
    } else if (!hasNext && thenLabel === elseLabel) {
      this.expression(register, expr, { ...context, register: Math.max(register, target) });
      const last = this.last();
      if (code.opcodeOf(last) === OP.MOVE && code.argA(last) === register) {
        this.patch(this.lastPc, code.withA, target);
      } else {
        this.emit(OP.MOVE, target, register, 0, line);
      }
    } else {
      this.expression(register, expr, ONE);
      if (hasNext) {
        this.emit(OP.TESTSET, target, register, flip, line);
      } else {
        this.emit(OP.TEST, register, 0, flip, line);
      }
    }
    this.jump(hasNext ? thenLabel : elseLabel, line);
  }

  private call(at: number, expr: Call, context: Context): number {
    let register = at;
    let funcRegister = at;
    if (context.type === 'local' && context.register === this.proto.numParameters - 1) {
      funcRegister = context.register;
      register = context.register;
    }
    let argCount = expr.args.length;
    let name: string;
    if (expr.func !== null) {
      register += this.expression(register, expr.func, ONE);
      name = calleeName(expr.func);
    } else {
      const registers: Registers = { next: register };
      const receiver = this.moveOperand(expr.receiver!, registers);
      const key = this.constantOperand(expr.method, registers, expr.line);
      this.emit(OP.SELF, funcRegister, receiver, key, expr.line);
      register = Math.max(receiver + 1, funcRegister + 2);
      argCount++;
      name = expr.method;
    }
    let isOpen = false;
    for (const [i, arg] of expr.args.entries()) {
      isOpen = i === expr.args.length - 1 && isOpenResult(arg);
      if (isOpen) {
        this.expression(register, arg, ALL);
      } else {
        register += this.expression(register, arg, ONE);
      }
    }
    this.emit(OP.CALL, funcRegister, isOpen ? 0 : argCount + 1, context.results + 2, expr.line);
    this.proto.callNames.set(this.lastPc, name);
    if (context.results === 0 && mustMove(context, funcRegister)) {
      this.emit(OP.MOVE, context.register, funcRegister, 0, expr.line);
      return 1;
    }
    if (this.registerTop > funcRegister + 2 + context.results || context.results < -1) {
      return 0;
    }
    return context.results + 1;
  }

  // --- final pass -----------------------------------------------------------------------------------------------

  /** Turns labels into distances, merges runs of moves and determines the number of registers. */
  private link(): void {
    const { instructions, proto } = this;
    let maxRegister = Math.max(1, proto.numParameters);
    let frameSize = maxRegister;
    let moves = 0;
    for (let pc = 0; pc < instructions.length; pc++) {
      const inst = instructions[pc]!;
      const op = code.opcodeOf(inst);
      if (op === OP.CLOSURE) {
        frameSize = Math.max(frameSize, code.argA(inst));
        pc += proto.prototypes[code.argBx(inst)]!.numUpvalues;
        moves = 0;
        continue;
      }
      if (op === OP.JMP) {
        const distance = this.jumpDistance(pc);
        instructions[pc] = distance === 0 ? code.withOpcode(inst, OP.NOP) : code.withSbx(inst, distance);
      } else {
        maxRegister = Math.max(maxRegister, highestRegister(op, inst));
        if (op === OP.FORLOOP) {
          frameSize = Math.max(frameSize, code.argA(inst) + 3);
        } else if (op === OP.TFORLOOP) {
          frameSize = Math.max(frameSize, code.argA(inst) + 2 + Math.max(3, code.argC(inst)));
        }
      }
      if (op === OP.MOVE) {
        moves++;
      } else {
        if (moves > 1) {
          this.patch(pc - moves, code.withOpcode, OP.MOVEN);
          this.patch(pc - moves, code.withC, Math.min(moves - 1, code.MAX_C));
        }
        moves = 0;
      }
    }
    maxRegister++;
    if (maxRegister > MAX_REGISTERS) {
      throw this.error(proto.lineDefined, 'register overflow(too many local variables)');
    }
    proto.numUsedRegisters = maxRegister;
    proto.frameSize = Math.max(frameSize + 1, maxRegister);
  }

  /** Distance of a jump; follows up to five jumps to jumps. */
  private jumpDistance(pc: number): number {
    let distance = 0;
    let inst = this.instructions[pc]!;
    for (let count = 0; code.opcodeOf(inst) === OP.JMP && count < 5; count++) {
      const next = (this.labelPcs.get(code.argSbx(inst)) ?? 0) - pc;
      if (next > code.MAX_SBX) {
        if (distance === 0) {
          throw this.error(this.proto.lineDefined, 'too long to jump.');
        }
        break;
      }
      distance = next;
      inst = this.instructions[pc + distance + 1]!;
    }
    return distance;
  }
}

/** Highest register an instruction needs, as far as gopher-lua counts it. */
function highestRegister(op: number, inst: number): number {
  const a = code.argA(inst);
  switch (op) {
    case OP.SETGLOBAL:
    case OP.SETUPVAL:
    case OP.EQ:
    case OP.LT:
    case OP.LE:
    case OP.TEST:
    case OP.TAILCALL:
    case OP.RETURN:
    case OP.FORPREP:
    case OP.FORLOOP:
    case OP.TFORLOOP:
    case OP.SETLIST:
    case OP.CLOSE:
      return 0;
    case OP.CALL:
      return a + code.argC(inst) - 2;
    case OP.VARARG:
      return a + code.argB(inst) - 1;
    case OP.SELF:
      return a + 1;
    case OP.LOADNIL:
      return code.argB(inst);
    default:
      return a;
  }
}

const ARITHMETIC = {
  '+': OP.ADD,
  '-': OP.SUB,
  '*': OP.MUL,
  '/': OP.DIV,
  '%': OP.MOD,
  '^': OP.POW,
} as const;

function calleeName(func: Expr): string {
  if (func.kind === 'ident') {
    return func.name;
  }
  return func.kind === 'index' && func.key.kind === 'string' ? func.key.value : '?';
}

/** Evaluates an arithmetic expression of number literals. */
function foldConstant(expr: Expr): number | undefined {
  if (expr.kind === 'number') {
    return expr.value;
  }
  if (expr.kind === 'minus') {
    const value = foldConstant(expr.operand);
    return value === undefined ? undefined : -value;
  }
  if (expr.kind !== 'arithmetic') {
    return undefined;
  }
  const left = foldConstant(expr.left);
  const right = left === undefined ? undefined : foldConstant(expr.right);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  switch (expr.operator) {
    case '+':
      return left + right;
    case '-':
      return left - right;
    case '*':
      return left * right;
    case '/':
      return left / right;
    case '%':
      return luaModulo(left, right);
    case '^':
      return goPow(left, right);
  }
}
