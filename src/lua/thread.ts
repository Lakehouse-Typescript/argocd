/**
 * The virtual machine: call stack, registers and the interpreter loop. A port of gopher-lua's `_vm.go` and
 * `_state.go`; the instruction set is described in opcodes.ts.
 */

import { compile } from './compiler.ts';
import {
  BYTES_PER_CHARACTER,
  chargeBytes,
  chargeSteps,
  chargeString,
  LONG_STRING,
  LuaAbort,
  meter,
  refuel,
} from './limits.ts';
import { formatNumber, goPow, luaModulo, parseNumber, toInt } from './number.ts';
import { parse } from './parser.ts';
import {
  builtinFunction,
  type FunctionProto,
  LuaFunction,
  LuaTable,
  LuaUserData,
  type LuaValue,
  typeName,
  Upvalue,
  valueToString,
} from './value.ts';

/** Passed as the number of wanted results to receive all of them. */
export const MULTIPLE = -1;
/** Returned by a library function to suspend the running coroutine. */
export const YIELD = -1;

/** gopher-lua's default sizes, which Argo CD does not change. */
const MAX_FRAMES = 256;
const MAX_REGISTERS = 256 * 20;
/** Limit for `__index` and `__newindex` chains. */
const MAX_META_CHAIN = 100;
/**
 * Limit for interpreter loops that run inside each other, which happens when a library function, a metamethod or a
 * coroutine calls Lua code. It keeps the native stack from overflowing.
 */
const MAX_NESTING = 420;
/** Budget units charged for a call, in instructions. */
const CALL_COST = 4;
const FIELDS_PER_FLUSH = 50;
const SBX_OFFSET = 131071;

/** An error raised by a script or by the interpreter; `pcall` catches it. */
export class LuaError {
  readonly value: LuaValue;
  /** The original interpreter crashes here, and Argo CD then shows the Lua stack trace in the message. */
  readonly isPanic: boolean;

  constructor(value: LuaValue, isPanic = false) {
    this.value = value;
    this.isPanic = isPanic;
  }
}

/** An activation record. Records are reused; `base` is the register of the function itself. */
interface CallFrame {
  fn: LuaFunction;
  pc: number;
  base: number;
  /** First register of the function; follows the extra arguments of a vararg function. */
  localBase: number;
  returnBase: number;
  argCount: number;
  /** Number of results the caller wants, or {@link MULTIPLE}. */
  wanted: number;
  tailCalls: number;
}

const NO_FUNCTION = builtinFunction(() => 0);

const newFrame = (): CallFrame => ({
  fn: NO_FUNCTION,
  pc: 0,
  base: 0,
  localBase: 0,
  returnBase: 0,
  argCount: 0,
  wanted: 0,
  tailCalls: 0,
});

/** State shared by all coroutines of a script. */
export class LuaState {
  readonly globals = new LuaTable();
  /** `package.loaded` and `package.loaders`, which `require` uses. */
  loaded = new LuaTable();
  loaders = new LuaTable();
  /** Metatables of types without individual metatables, by type name. */
  readonly typeMetatables = new Map<string, LuaTable>();
  readonly main: LuaThread;
  current: LuaThread;
  /** Receives the output of `print`. */
  readonly print: ((text: string) => void) | undefined;
  /** The generator behind `math.random`. */
  random: () => number = Math.random;

  constructor(print?: (text: string) => void) {
    this.print = print;
    this.main = new LuaThread(this);
    this.current = this.main;
  }
}

/** Iterator functions of `pairs` and `ipairs`; the loop in {@link LuaThread} recognises them. */
export const PAIRS_NEXT = builtinFunction((L) => {
  const table = L.checkTable(1);
  const position = table.nextPosition(table.positionOf(L.arg(2)));
  if (position < 0) {
    return 0;
  }
  L.push(table.keyAt(position));
  L.push(table.valueAt(position));
  return 2;
});
export const IPAIRS_NEXT = builtinFunction((L) => {
  const table = L.checkTable(1);
  const index = L.checkInt(2) + 1;
  const value = table.getIndex(index);
  if (value === undefined) {
    return 0;
  }
  L.push(index);
  L.push(value);
  return 2;
});

/** A coroutine, or the main program: a call stack with its registers. */
export class LuaThread {
  readonly state: LuaState;
  /** Environment of functions loaded by this thread. */
  env: LuaTable;
  readonly registers: LuaValue[] = [];
  /** First free register. */
  top = 0;
  private readonly frames: CallFrame[] = [];
  private depth = 0;
  /** The running frame. */
  frame: CallFrame = newFrame();
  private openUpvalues: Upvalue | null = null;
  /** An `xpcall` handler is active, so errors must not close upvalues. */
  private hasHandler = false;
  /** Interpreter loops of this thread that are active. */
  private nested = 0;

  /** The coroutine that resumed this one. */
  resumer: LuaThread | null = null;
  isDead = false;
  private body: LuaFunction | null = null;
  private yielded: LuaValue[] | null = null;
  private yieldBase = 0;
  private yieldWanted = 0;

  constructor(state: LuaState) {
    this.state = state;
    this.env = state.globals;
  }

  // --- access for library functions -----------------------------------------------------------------------------

  /** Number of arguments of the running library function. */
  get argCount(): number {
    return this.top - this.frame.localBase;
  }

  /** The n-th argument, counted from 1. */
  arg(n: number): LuaValue {
    const register = this.frame.localBase + n - 1;
    return register < this.top ? this.registers[register] : undefined;
  }

  push(value: LuaValue): void {
    if (this.top >= MAX_REGISTERS) {
      throw this.error('registry overflow');
    }
    this.registers[this.top++] = value;
  }

  pop(): LuaValue {
    return this.registers[--this.top];
  }

  /** Raises "registry overflow" if so many values do not fit on the stack. */
  reserve(count: number): void {
    if (this.top + count > MAX_REGISTERS) {
      throw this.error('registry overflow');
    }
  }

  checkAny(n: number): LuaValue {
    if (n > this.argCount) {
      throw this.argError(n, 'value expected');
    }
    return this.arg(n);
  }

  checkTable(n: number): LuaTable {
    const value = this.arg(n);
    if (value instanceof LuaTable) {
      return value;
    }
    throw this.typeError(n, 'table');
  }

  checkFunction(n: number): LuaFunction {
    const value = this.arg(n);
    if (value instanceof LuaFunction) {
      return value;
    }
    throw this.typeError(n, 'function');
  }

  checkString(n: number): string {
    const value = this.arg(n);
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number') {
      return formatNumber(value);
    }
    throw this.typeError(n, 'string');
  }

  checkNumber(n: number): number {
    const value = this.arg(n);
    if (typeof value === 'number') {
      return value;
    }
    const parsed = typeof value === 'string' ? parseNumber(value) : undefined;
    if (parsed === undefined) {
      throw this.typeError(n, 'number');
    }
    return parsed;
  }

  /** An integer argument. Unlike {@link checkNumber} it does not accept strings, as in gopher-lua. */
  checkInt(n: number): number {
    const value = this.arg(n);
    if (typeof value === 'number') {
      return toInt(value);
    }
    throw this.typeError(n, 'number');
  }

  optInt(n: number, fallback: number): number {
    return this.arg(n) === undefined ? fallback : this.checkInt(n);
  }

  /** An optional string argument; numbers are not accepted. */
  optString(n: number, fallback: string): string {
    const value = this.arg(n);
    if (value === undefined || typeof value === 'string') {
      return value ?? fallback;
    }
    throw this.typeError(n, 'string');
  }

  argError(n: number, message: string): LuaError {
    return this.error(`bad argument #${n} to ${this.frameName(this.depth - 1).name} (${message})`);
  }

  typeError(n: number, expected: string): LuaError {
    return this.argError(n, `${expected} expected, got ${typeName(this.arg(n))}`);
  }

  // --- errors and stack inspection ------------------------------------------------------------------------------

  /** Builds an error with the position of the code at the given level, 1 being the running Lua function. */
  error(message: string, level = 1): LuaError {
    this.closeForError();
    return new LuaError(level > 0 ? `${this.where(level - 1, true)} ${message}` : message);
  }

  /** Builds an error with an arbitrary value. */
  errorValue(value: LuaValue): LuaError {
    this.closeForError();
    return new LuaError(value);
  }

  /** Builds the error that stands for a crash of the original interpreter. */
  panic(message: string): LuaError {
    return new LuaError(message, true);
  }

  /** gopher-lua detaches captured variables when an error is raised, even if a caller will catch it. */
  private closeForError(): void {
    if (!this.hasHandler) {
      for (let i = this.depth - 1; i >= 0; i--) {
        const { fn, localBase } = this.frames[i]!;
        if (fn.proto !== null) {
          this.closeUpvalues(localBase);
        }
      }
    }
  }

  /** Index of the frame at a level, or -1. Every tail call that a frame has made counts as a level. */
  private frameIndex(level: number): number {
    let index = this.depth - 1;
    let rest = level;
    for (; rest > 0 && index >= 0; index--) {
      const { fn, tailCalls } = this.frames[index]!;
      rest -= fn.proto === null ? 1 : 1 + tailCalls;
    }
    if (rest === 0) {
      return index;
    }
    return rest < 0 && this.depth > 0 ? 0 : -1;
  }

  /** The frame at a level, for the debug library. */
  frameAt(level: number): CallFrame | undefined {
    const index = this.frameIndex(level);
    return index < 0 ? undefined : this.frames[index];
  }

  /** The function that many calls up, without regard to tail calls; 0 is the running library function. */
  callerAt(level: number): LuaFunction | undefined {
    return level < this.depth ? this.frames[this.depth - 1 - level]?.fn : undefined;
  }

  /** Position such as `<string>:12:`. */
  where(level: number, skipBuiltins: boolean): string {
    for (let at = level; ; at++) {
      const frame = this.frameAt(at);
      if (frame === undefined) {
        return '';
      }
      const { proto } = frame.fn;
      if (proto !== null) {
        return `${proto.sourceName}:${proto.lines[frame.pc - 1] ?? 0}:`;
      }
      if (!skipBuiltins) {
        return '[G]:';
      }
    }
  }

  /** Name under which the function of a frame was called. */
  frameName(index: number): { name: string; isChunk: boolean } {
    if (index <= 0) {
      return { name: this === this.state.main ? 'main chunk' : 'corountine', isChunk: true };
    }
    const { fn, tailCalls } = this.frames[index]!;
    const caller = this.frames[index - 1]!;
    const position = fn.proto === null ? undefined : `<${fn.proto.sourceName}:${fn.proto.lineDefined}>`;
    const name = caller.fn.proto?.callNames.get(caller.pc - 1);
    if (name === undefined || ((name === '?' || tailCalls > 0) && position !== undefined)) {
      return { name: position ?? '(anonymous)', isChunk: false };
    }
    return { name, isChunk: false };
  }

  /** True for the frame that a script or coroutine started with. */
  isBottom(frame: CallFrame): boolean {
    return frame === this.frames[0];
  }

  /** {@link frameName} for a frame returned by {@link frameAt}. */
  nameOf(frame: CallFrame): string {
    return this.frameName(this.frames.indexOf(frame)).name;
  }

  /** The text `debug.traceback` returns. */
  traceback(level: number): string {
    let lines: string[] = [];
    for (let i = 0; ; i++) {
      const index = this.frameIndex(i);
      if (index < 0) {
        break;
      }
      const { name, isChunk } = this.frameName(index);
      const shown = isChunk ? name : /^[(<]/.test(name) ? `function ${name}` : `function '${name}'`;
      lines.push(`\t${this.where(i, false)} in ${shown}`);
      const { fn, tailCalls } = this.frames[index]!;
      if (fn.proto !== null) {
        for (let call = 0; call < tailCalls; call++) {
          i++;
          if (lines.length < 64) {
            lines.push('\t(tailcall): ?');
          }
        }
      }
    }
    lines.push('\t[G]: ?');
    lines = lines.slice(Math.max(0, Math.min(level, lines.length)));
    if (lines.length > 20) {
      lines = [...lines.slice(0, 7), '\t...', ...lines.slice(-7)];
    }
    return `stack traceback:\n${lines.join('\n')}`;
  }

  /** Name and register of a visible local variable, or of a temporary value. */
  findLocal(frame: CallFrame, n: number): { name: string; register: number } | undefined {
    const register = frame.localBase + n - 1;
    const { proto } = frame.fn;
    if (proto !== null) {
      let rest = n;
      for (const { name, startPc, endPc } of proto.locals) {
        if (startPc >= frame.pc - 1) {
          break;
        }
        if (frame.pc - 1 < endPc && --rest === 0) {
          return { name, register };
        }
      }
    }
    const index = this.frames.indexOf(frame);
    const top = index === this.depth - 1 ? this.top : this.frames[index + 1]!.base;
    return n > 0 && top - frame.localBase >= n ? { name: '(*temporary)', register } : undefined;
  }

  // --- upvalues -------------------------------------------------------------------------------------------------

  private closeUpvalues(from: number): void {
    let previous: Upvalue | null = null;
    let upvalue = this.openUpvalues;
    while (upvalue !== null && upvalue.index < from) {
      previous = upvalue;
      upvalue = upvalue.next;
    }
    if (upvalue === null) {
      return;
    }
    if (previous === null) {
      this.openUpvalues = null;
    } else {
      previous.next = null;
    }
    for (; upvalue !== null; upvalue = upvalue.next) {
      upvalue.close();
    }
  }

  private findUpvalue(index: number): Upvalue {
    let previous: Upvalue | null = null;
    let next = this.openUpvalues;
    while (next !== null && next.index < index) {
      previous = next;
      next = next.next;
    }
    if (next !== null && next.index === index) {
      return next;
    }
    const upvalue = new Upvalue(this.registers, index);
    upvalue.next = next;
    if (previous === null) {
      this.openUpvalues = upvalue;
    } else {
      previous.next = upvalue;
    }
    return upvalue;
  }

  // --- metatables and slow paths of instructions ----------------------------------------------------------------

  /** The metatable without regard to `__metatable`. */
  metatable(value: LuaValue): LuaTable | undefined {
    if (value instanceof LuaTable || value instanceof LuaUserData) {
      return value.metatable;
    }
    const { typeMetatables } = this.state;
    return typeMetatables.size === 0 ? undefined : typeMetatables.get(typeName(value));
  }

  metaField(value: LuaValue, event: string): LuaValue {
    return this.metatable(value)?.getString(event);
  }

  private binaryMetaField(left: LuaValue, right: LuaValue, event: string): LuaValue {
    return this.metaField(left, event) ?? this.metaField(right, event);
  }

  /** Calls a metamethod with up to three arguments and returns its first result. */
  private callMeta(fn: LuaFunction, a: LuaValue, b?: LuaValue, count = 2): LuaValue {
    this.push(fn);
    this.push(a);
    if (count > 1) {
      this.push(b);
    }
    this.call(count, 1);
    return this.pop();
  }

  /** `object[key]` with metamethods. */
  index(object: LuaValue, key: LuaValue): LuaValue {
    let current = object;
    for (let i = 0; i < MAX_META_CHAIN; i++) {
      const isTable = current instanceof LuaTable;
      if (isTable) {
        const value = (current as LuaTable).get(key);
        if (value !== undefined) {
          return value;
        }
      }
      const handler = this.metaField(current, '__index');
      if (handler === undefined) {
        if (!isTable) {
          throw this.indexError(current, key);
        }
        return undefined;
      }
      if (handler instanceof LuaFunction) {
        return this.callMeta(handler, current, key);
      }
      current = handler;
    }
    throw this.error('too many recursions in gettable');
  }

  private indexError(value: LuaValue, key: LuaValue): LuaError {
    return this.error(
      `attempt to index a non-table object(${typeName(value)}) with key '${valueToString(key)}'`,
    );
  }

  /** `object[key] = value` with metamethods. */
  setIndex(object: LuaValue, key: LuaValue, value: LuaValue): void {
    let current = object;
    for (let i = 0; i < MAX_META_CHAIN; i++) {
      const table = current instanceof LuaTable ? current : null;
      if (table !== null && table.get(key) !== undefined) {
        table.set(key, value);
        return;
      }
      const handler = this.metaField(current, '__newindex');
      if (handler === undefined) {
        if (table === null) {
          throw this.indexError(current, key);
        }
        this.rawSet(table, key, value);
        return;
      }
      if (handler instanceof LuaFunction) {
        this.push(handler);
        this.push(current);
        this.push(key);
        this.push(value);
        this.call(3, 0);
        return;
      }
      current = handler;
    }
    throw this.error('too many recursions in settable');
  }

  rawSet(table: LuaTable, key: LuaValue, value: LuaValue): void {
    if (key === undefined) {
      throw this.error('table index is nil');
    }
    if (Number.isNaN(key)) {
      throw this.error('table index is NaN');
    }
    table.set(key, value);
  }

  private arithmetic(op: number, left: LuaValue, right: LuaValue): LuaValue {
    const event = ARITHMETIC_EVENTS[op - 15]!;
    const handler = this.binaryMetaField(left, right, `__${event}`);
    if (handler instanceof LuaFunction) {
      return this.callMeta(handler, left, right);
    }
    const l = typeof left === 'string' ? (parseNumber(left) ?? left) : left;
    const r = typeof right === 'string' ? (parseNumber(right) ?? right) : right;
    if (typeof l !== 'number' || typeof r !== 'number') {
      throw this.error(`cannot perform ${event} operation between ${typeName(l)} and ${typeName(r)}`);
    }
    switch (op) {
      case 15:
        return l + r;
      case 16:
        return l - r;
      case 17:
        return l * r;
      case 18:
        return l / r;
      case 19:
        return luaModulo(l, r);
      default:
        return goPow(l, r);
    }
  }

  private negate(value: LuaValue): LuaValue {
    const handler = this.metaField(value, '__unm');
    if (handler instanceof LuaFunction) {
      return this.callMeta(handler, value, undefined, 1);
    }
    const parsed = typeof value === 'string' ? parseNumber(value) : undefined;
    if (parsed === undefined) {
      throw this.error('__unm undefined');
    }
    return -parsed;
  }

  private lengthOf(value: LuaValue): LuaValue {
    const handler = this.metaField(value, '__len');
    if (handler instanceof LuaFunction) {
      return this.callMeta(handler, value, undefined, 1);
    }
    if (value instanceof LuaTable) {
      return value.length();
    }
    throw this.error('__len undefined');
  }

  /** Joins the values of the registers from `first` to `last`. */
  concat(first: number, last: number): LuaValue {
    const { registers } = this;
    let right = registers[last];
    let i = last - 1;
    while (i >= first) {
      const left = registers[i];
      if (!isConcatenable(left) || !isConcatenable(right)) {
        const handler = this.binaryMetaField(left, right, '__concat');
        if (!(handler instanceof LuaFunction)) {
          throw this.error(
            `cannot perform concat operation between ${typeName(left)} and ${typeName(right)}`,
          );
        }
        right = this.callMeta(handler, left, right);
        i--;
        continue;
      }
      let text = concatText(right);
      for (; i >= first; i--) {
        const next = registers[i];
        if (!isConcatenable(next)) {
          break;
        }
        text = concatText(next) + text;
      }
      chargeString(text.length);
      right = text;
    }
    return right;
  }

  lessThan(left: LuaValue, right: LuaValue): boolean {
    if (typeof left === 'number' && typeof right === 'number') {
      return left < right;
    }
    if (typeof left === 'string' && typeof right === 'string') {
      chargeSteps(Math.min(left.length, right.length) >> 3);
      return left < right;
    }
    return this.compareMeta(left, right, '__lt');
  }

  private lessOrEqual(left: LuaValue, right: LuaValue): boolean {
    if (typeof left === 'number' && typeof right === 'number') {
      return left <= right;
    }
    if (typeof left === 'string' && typeof right === 'string') {
      chargeSteps(Math.min(left.length, right.length) >> 3);
      return left <= right;
    }
    const type = typeName(left);
    if (type !== 'number' && type === typeName(right)) {
      const result = this.relation(left, right, '__le');
      if (result !== undefined) {
        return result;
      }
      return !this.compareMeta(right, left, '__lt');
    }
    throw this.compareError(left, right);
  }

  private compareMeta(left: LuaValue, right: LuaValue, event: string): boolean {
    const type = typeName(left);
    const result =
      type !== 'number' && type === typeName(right) ? this.relation(left, right, event) : undefined;
    if (result === undefined) {
      throw this.compareError(left, right);
    }
    return result;
  }

  private compareError(left: LuaValue, right: LuaValue): LuaError {
    return this.error(`attempt to compare ${typeName(left)} with ${typeName(right)}`);
  }

  /** Calls a comparison metamethod if both values have the same one. */
  private relation(left: LuaValue, right: LuaValue, event: string): boolean | undefined {
    const handler = this.metaField(left, event);
    if (!(handler instanceof LuaFunction) || handler !== this.metaField(right, event)) {
      return undefined;
    }
    return isTruthy(this.callMeta(handler, left, right));
  }

  /** `==` of two values that are not the same. */
  private equalObjects(left: LuaValue, right: LuaValue): boolean {
    const comparable =
      (left instanceof LuaTable && right instanceof LuaTable) ||
      (left instanceof LuaUserData && right instanceof LuaUserData);
    return comparable && this.relation(left, right, '__eq') === true;
  }

  // --- calls ----------------------------------------------------------------------------------------------------

  /** Compiles a chunk. Throws a LuaSyntaxError. */
  load(source: string, name: string): LuaFunction {
    chargeBytes(source.length * BYTES_PER_CHARACTER);
    return new LuaFunction(compile(parse(source, name), name), null, this.env, []);
  }

  /**
   * Calls the function below the topmost `argCount` registers. The results replace function and arguments, or go to
   * `returnBase`.
   */
  call(argCount: number, wanted: number, returnBase = -1): void {
    const base = this.top - argCount - 1;
    const to = returnBase < 0 ? base : returnBase;
    const builtin = this.enter(base, argCount, wanted, to);
    if (builtin === null) {
      this.run(this.depth - 1);
    } else if (this.runBuiltin(builtin)) {
      this.yielded = null;
      throw this.error('attempt to yield across metamethod/C-call boundary');
    }
    if (wanted >= 0) {
      this.top = to + wanted;
    }
  }

  /**
   * Calls like {@link call}, but catches errors: the error value goes to the handler if there is one. Returns the
   * error, or null after a successful call.
   */
  protectedCall(
    argCount: number,
    wanted: number,
    handler: LuaFunction | null,
    returnBase = -1,
  ): LuaError | null {
    const { depth, nested } = this;
    const { nesting } = meter;
    const base = this.top - argCount - 1;
    if (handler !== null) {
      this.hasHandler = true;
    }
    let failure: LuaError;
    try {
      this.call(argCount, wanted, returnBase);
      this.hasHandler = false;
      return null;
    } catch (error) {
      failure = this.caught(error);
      this.hasHandler = false;
    }
    if (handler !== null) {
      try {
        // The failed frames are still on the stack, so the handler can inspect them.
        meter.nesting = Math.min(meter.nesting, nesting + 1);
        this.push(handler);
        this.push(failure.value);
        this.call(1, 1);
        failure = new LuaError(this.pop());
      } catch (error) {
        failure = this.caught(error);
      }
      this.closeUpvalues(base);
    }
    this.depth = depth;
    this.frame = this.frames[depth - 1] ?? this.frame;
    this.top = base;
    this.nested = nested;
    meter.nesting = nesting;
    return failure;
  }

  /** Lets errors pass that a script cannot catch. */
  private caught(error: unknown): LuaError {
    if (error instanceof LuaError) {
      return error;
    }
    if (error instanceof RangeError && error.message.includes('call stack')) {
      throw new LuaAbort('stack overflow');
    }
    throw error;
  }

  /**
   * Pushes a frame for the function in register `base`. Returns the function if it is a library function, which the
   * caller runs with {@link runBuiltin}, and null for a Lua function.
   */
  private enter(base: number, argCount: number, wanted: number, returnBase: number): LuaFunction | null {
    const { registers } = this;
    const localBase = base + 1;
    let fn = registers[base];
    let count = argCount;
    if (!(fn instanceof LuaFunction)) {
      const handler = this.metaField(fn, '__call');
      if (!(handler instanceof LuaFunction)) {
        throw this.error('attempt to call a non-function object');
      }
      this.reserve(1);
      for (let i = localBase + count; i > localBase; i--) {
        registers[i] = registers[i - 1];
      }
      registers[localBase] = fn;
      count++;
      fn = handler;
    }
    if (this.depth >= MAX_FRAMES) {
      throw this.error('stack overflow');
    }
    const { proto } = fn;
    const first = proto === null ? localBase : this.prepareRegisters(proto, localBase, count);
    let frame = this.frames[this.depth];
    if (frame === undefined) {
      frame = newFrame();
      this.frames.push(frame);
    }
    this.depth++;
    this.frame = frame;
    frame.fn = fn;
    frame.pc = 0;
    frame.base = base;
    frame.localBase = first;
    frame.returnBase = returnBase;
    frame.argCount = count;
    frame.wanted = wanted;
    frame.tailCalls = 0;
    if (proto === null) {
      this.top = localBase + count;
      return fn;
    }
    this.top = first + proto.frameSize;
    return null;
  }

  /** Arranges arguments and clears local registers. Returns the first register of the function. */
  private prepareRegisters(proto: FunctionProto, localBase: number, argCount: number): number {
    const { registers } = this;
    const { numParameters, frameSize } = proto;
    const used = Math.max(argCount, numParameters);
    const first = proto.isVararg ? localBase + used : localBase;
    if (
      first + Math.max(proto.numUsedRegisters, proto.isVararg ? numParameters + 1 : argCount) >
      MAX_REGISTERS
    ) {
      throw this.error('registry overflow');
    }
    const end = first + frameSize;
    while (registers.length < end) {
      registers.push(undefined);
    }
    for (let i = argCount; i < numParameters; i++) {
      registers[localBase + i] = undefined;
    }
    for (let i = first + numParameters; i < end; i++) {
      registers[i] = undefined;
    }
    if (!proto.isVararg) {
      return first;
    }
    // Extra arguments stay below the frame, where VARARG finds them; the named ones move up.
    for (let i = 0; i < numParameters; i++) {
      registers[first + i] = registers[localBase + i];
      registers[localBase + i] = undefined;
    }
    if (proto.needsArg) {
      const extra = registers.slice(localBase + numParameters, localBase + used);
      chargeBytes(extra.length * 16 + 128);
      registers[first + numParameters] = new LuaTable(extra, ['n'], [extra.length]);
    }
    return first;
  }

  /** Runs a library function whose frame is on the stack. Returns true if it suspended the coroutine. */
  private runBuiltin(fn: LuaFunction): boolean {
    const { frame, registers } = this;
    const count = fn.builtin!(this);
    const { returnBase, wanted } = frame;
    if (count < 0) {
      if (this.resumer === null) {
        throw this.error('can not yield from outside of a coroutine');
      }
      if (this.nested > 1) {
        throw this.error('attempt to yield across metamethod/C-call boundary');
      }
      this.yielded = registers.slice(frame.localBase, this.top);
      this.yieldBase = returnBase;
      this.yieldWanted = wanted;
      this.leave();
      return true;
    }
    const from = this.top - count;
    const total = wanted < 0 ? count : wanted;
    for (let i = 0; i < total; i++) {
      registers[returnBase + i] = i < count ? registers[from + i] : undefined;
    }
    this.top = returnBase + total;
    this.leave();
    return false;
  }

  private leave(): void {
    this.depth--;
    if (this.depth > 0) {
      this.frame = this.frames[this.depth - 1]!;
    }
  }

  // --- coroutines -----------------------------------------------------------------------------------------------

  /** Creates a coroutine that will run `fn`. */
  newThread(fn: LuaFunction): LuaThread {
    chargeBytes(1024);
    const thread = new LuaThread(this.state);
    thread.env = this.env;
    thread.body = fn;
    return thread;
  }

  /** Continues a suspended coroutine until it yields or ends, and returns the values it passes back. */
  resume(thread: LuaThread, args: LuaValue[]): LuaValue[] {
    const { state } = this;
    const { nesting } = meter;
    thread.resumer = this;
    state.current = thread;
    let values: LuaValue[];
    try {
      values = thread.continue(args);
    } catch (error) {
      const failure = this.caught(error);
      thread.isDead = true;
      thread.resumer = null;
      meter.nesting = nesting;
      state.current = this;
      throw failure;
    }
    thread.resumer = null;
    state.current = this;
    return values;
  }

  private continue(args: LuaValue[]): LuaValue[] {
    const { body } = this;
    let suspended = false;
    if (body !== null) {
      this.body = null;
      this.push(body);
      for (const arg of args) {
        this.push(arg);
      }
      const builtin = this.enter(0, args.length, MULTIPLE, 0);
      if (builtin !== null) {
        this.nested = 1;
        suspended = this.runBuiltin(builtin);
        this.nested = 0;
      }
    } else {
      this.receive(args);
    }
    if (!suspended && this.depth > 0) {
      this.run(0);
    }
    const { yielded } = this;
    if (yielded !== null) {
      this.yielded = null;
      return yielded;
    }
    this.isDead = true;
    return this.registers.slice(0, this.top);
  }

  /** Stores the arguments of `resume` as results of the pending `yield`. */
  private receive(args: LuaValue[]): void {
    const total = this.yieldWanted < 0 ? args.length : this.yieldWanted;
    if (this.yieldBase + total > MAX_REGISTERS) {
      throw this.error('registry overflow');
    }
    for (let i = 0; i < total; i++) {
      this.registers[this.yieldBase + i] = args[i];
    }
    this.top = this.yieldBase + total;
    const { fn, localBase } = this.frame;
    if (this.yieldWanted >= 0 && this.depth > 0 && fn.proto !== null) {
      this.top = localBase + fn.proto.frameSize;
    }
  }

  // --- interpreter loop -----------------------------------------------------------------------------------------

  /** Clears the registers above `from` that belong to the frame; see `clearsRegisters`. */
  private clearFrom(from: number, end: number): void {
    for (let i = from; i < end; i++) {
      this.registers[i] = undefined;
    }
  }

  /**
   * Executes instructions until the stack is down to `stop` frames, or the coroutine yields. The case labels are the
   * values of {@link OP}, written as literals so that V8 compiles a jump table.
   */
  private run(stop: number): void {
    if (++meter.nesting > MAX_NESTING) {
      throw this.error('stack overflow');
    }
    this.nested++;
    const R = this.registers;
    let frame = this.frame;
    let fn = frame.fn;
    let proto = fn.proto!;
    let code = proto.code;
    let K = proto.constants;
    let cache = proto.cache;
    let base = frame.localBase;
    let pc = frame.pc;

    for (;;) {
      const inst = code[pc++]!;
      frame.pc = pc;
      const ra = base + ((inst >>> 18) & 0xff);
      switch (inst >>> 26) {
        case 0: // MOVE
          R[ra] = R[base + (inst & 0x1ff)];
          break;
        case 1: {
          // MOVEN
          R[ra] = R[base + (inst & 0x1ff)];
          for (let n = (inst >>> 9) & 0x1ff; n > 0; n--) {
            const move = code[pc++]!;
            R[base + ((move >>> 18) & 0xff)] = R[base + (move & 0x1ff)];
          }
          break;
        }
        case 2: // LOADK
          R[ra] = K[inst & 0x3ffff];
          break;
        case 3: // LOADBOOL
          R[ra] = (inst & 0x1ff) !== 0;
          if (((inst >>> 9) & 0x1ff) !== 0) {
            pc++;
          }
          break;
        case 4: {
          // LOADNIL
          const last = base + (inst & 0x1ff);
          for (let i = ra; i <= last; i++) {
            R[i] = undefined;
          }
          break;
        }
        case 5: {
          // GETUPVAL
          const upvalue = fn.upvalues[inst & 0x1ff]!;
          R[ra] = upvalue.registers === null ? upvalue.value : upvalue.registers[upvalue.index];
          break;
        }
        case 6: {
          // GETGLOBAL
          const env = fn.env!;
          const key = K[inst & 0x3ffff] as string;
          const at = env.source === null ? cache[pc]! : 0;
          let value: LuaValue;
          if (at < env.keys.length && env.keys[at] === key) {
            value = env.values[at];
          } else {
            const found = env.findString(key);
            if (found >= 0) {
              cache[pc] = found;
              value = env.values[found];
            }
          }
          if (value === undefined && env.metatable !== undefined) {
            value = this.index(env, key);
          }
          R[ra] = value;
          break;
        }
        case 7: {
          // GETTABLE
          const object = R[base + (inst & 0x1ff)];
          const c = (inst >>> 9) & 0x1ff;
          const key = c > 255 ? K[c & 255] : R[base + c];
          if (object instanceof LuaTable) {
            const value = object.get(key);
            if (value !== undefined || object.metatable === undefined) {
              R[ra] = value;
              break;
            }
          }
          R[ra] = this.index(object, key);
          break;
        }
        case 8: {
          // GETTABLEKS
          const object = R[base + (inst & 0x1ff)];
          const c = (inst >>> 9) & 0x1ff;
          const key = (c > 255 ? K[c & 255] : R[base + c]) as string;
          if (object instanceof LuaTable) {
            const at = object.source === null ? cache[pc]! : 0;
            let value: LuaValue;
            if (at < object.keys.length && object.keys[at] === key) {
              value = object.values[at];
            } else {
              const found = object.findString(key);
              if (found >= 0) {
                cache[pc] = found;
                value = object.values[found];
              }
            }
            if (value !== undefined || object.metatable === undefined) {
              R[ra] = value;
              break;
            }
          }
          R[ra] = this.index(object, key);
          break;
        }
        case 9: {
          // SETGLOBAL
          const env = fn.env!;
          const key = K[inst & 0x3ffff] as string;
          if (env.metatable === undefined) {
            const at = env.source === null ? cache[pc]! : 0;
            if (at < env.keys.length && env.keys[at] === key) {
              env.values[at] = R[ra];
            } else {
              cache[pc] = env.setString(key, R[ra]);
            }
          } else {
            this.setIndex(env, key, R[ra]);
          }
          break;
        }
        case 10: // SETUPVAL
          fn.upvalues[inst & 0x1ff]!.set(R[ra]);
          break;
        case 11: {
          // SETTABLE
          const object = R[ra];
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const key = b > 255 ? K[b & 255] : R[base + b];
          const value = c > 255 ? K[c & 255] : R[base + c];
          if (object instanceof LuaTable && object.metatable === undefined) {
            this.rawSet(object, key, value);
          } else {
            this.setIndex(object, key, value);
          }
          break;
        }
        case 12: {
          // SETTABLEKS
          const object = R[ra];
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const key = (b > 255 ? K[b & 255] : R[base + b]) as string;
          const value = c > 255 ? K[c & 255] : R[base + c];
          if (object instanceof LuaTable && object.metatable === undefined) {
            const at = object.source === null ? cache[pc]! : 0;
            if (at < object.keys.length && object.keys[at] === key) {
              object.values[at] = value;
            } else {
              cache[pc] = object.setString(key, value);
            }
          } else {
            this.setIndex(object, key, value);
          }
          break;
        }
        case 13: // NEWTABLE
          chargeBytes(128);
          R[ra] = new LuaTable();
          break;
        case 14: {
          // SELF
          const object = R[base + (inst & 0x1ff)];
          const c = (inst >>> 9) & 0x1ff;
          R[ra] = this.index(object, c > 255 ? K[c & 255] : R[base + c]);
          R[ra + 1] = object;
          break;
        }
        case 15: {
          // ADD
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          R[ra] =
            typeof left === 'number' && typeof right === 'number'
              ? left + right
              : this.arithmetic(15, left, right);
          break;
        }
        case 16: {
          // SUB
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          R[ra] =
            typeof left === 'number' && typeof right === 'number'
              ? left - right
              : this.arithmetic(16, left, right);
          break;
        }
        case 17: {
          // MUL
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          R[ra] =
            typeof left === 'number' && typeof right === 'number'
              ? left * right
              : this.arithmetic(17, left, right);
          break;
        }
        case 18: {
          // DIV
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          R[ra] =
            typeof left === 'number' && typeof right === 'number'
              ? left / right
              : this.arithmetic(18, left, right);
          break;
        }
        case 19: // MOD
        case 20: {
          // POW
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          const op = inst >>> 26;
          if (typeof left === 'number' && typeof right === 'number') {
            R[ra] = op === 19 ? luaModulo(left, right) : goPow(left, right);
          } else {
            R[ra] = this.arithmetic(op, left, right);
          }
          break;
        }
        case 21: {
          // UNM
          const value = R[base + (inst & 0x1ff)];
          R[ra] = typeof value === 'number' ? -value : this.negate(value);
          break;
        }
        case 22: {
          // NOT
          const value = R[base + (inst & 0x1ff)];
          R[ra] = value === undefined || value === false;
          break;
        }
        case 23: {
          // LEN
          const value = R[base + (inst & 0x1ff)];
          R[ra] = typeof value === 'string' ? value.length : this.lengthOf(value);
          break;
        }
        case 24: // CONCAT
          R[ra] = this.concat(base + (inst & 0x1ff), base + ((inst >>> 9) & 0x1ff));
          break;
        case 25: {
          // JMP
          const distance = (inst & 0x3ffff) - SBX_OFFSET;
          pc += distance;
          if (distance < 0) {
            meter.fuel += distance;
            if (meter.fuel < 0) {
              refuel();
            }
          }
          break;
        }
        case 26: {
          // EQ
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          if (typeof left === 'string' && left.length >= LONG_STRING) {
            chargeSteps(left.length >> 3);
          }
          const equal =
            left === right ||
            (typeof left === 'object' && typeof right === 'object' && this.equalObjects(left, right));
          if ((equal ? 0 : 1) === ((inst >>> 18) & 0xff)) {
            pc++;
          }
          break;
        }
        case 27: {
          // LT
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          const less =
            typeof left === 'number' && typeof right === 'number' ? left < right : this.lessThan(left, right);
          if ((less ? 0 : 1) === ((inst >>> 18) & 0xff)) {
            pc++;
          }
          break;
        }
        case 28: {
          // LE
          const b = inst & 0x1ff;
          const c = (inst >>> 9) & 0x1ff;
          const left = b > 255 ? K[b & 255] : R[base + b];
          const right = c > 255 ? K[c & 255] : R[base + c];
          const less =
            typeof left === 'number' && typeof right === 'number'
              ? left <= right
              : this.lessOrEqual(left, right);
          if ((less ? 0 : 1) === ((inst >>> 18) & 0xff)) {
            pc++;
          }
          break;
        }
        case 29: {
          // TEST
          const value = R[ra];
          if ((value !== undefined && value !== false) === (((inst >>> 9) & 0x1ff) === 0)) {
            pc++;
          }
          break;
        }
        case 30: {
          // TESTSET
          const value = R[base + (inst & 0x1ff)];
          if ((value !== undefined && value !== false) === (((inst >>> 9) & 0x1ff) === 0)) {
            pc++;
          } else {
            R[ra] = value;
          }
          break;
        }
        case 31: // CALL
        case 32: {
          // TAILCALL
          meter.fuel -= CALL_COST;
          if (meter.fuel < 0) {
            refuel();
          }
          const isTail = inst >>> 26 === 32;
          const b = inst & 0x1ff;
          const argCount = b === 0 ? this.top - ra - 1 : b - 1;
          if (isTail) {
            this.closeUpvalues(base);
            if (this.replaceFrame(frame, ra, argCount)) {
              fn = frame.fn;
              proto = fn.proto!;
              code = proto.code;
              K = proto.constants;
              cache = proto.cache;
              base = frame.localBase;
              pc = 0;
              break;
            }
            // A library function is called normally; the RETURN that follows passes its results on.
          }
          const wanted = isTail ? MULTIPLE : ((inst >>> 9) & 0x1ff) - 1;
          const builtin = this.enter(ra, argCount, wanted, ra);
          if (builtin === null) {
            frame = this.frame;
            fn = frame.fn;
            proto = fn.proto!;
            code = proto.code;
            K = proto.constants;
            cache = proto.cache;
            base = frame.localBase;
            pc = 0;
            break;
          }
          if (this.runBuiltin(builtin)) {
            this.nested--;
            meter.nesting--;
            return;
          }
          if (proto.clearsRegisters) {
            this.clearFrom(this.top, base + proto.frameSize);
          }
          if (wanted >= 0) {
            this.top = base + proto.frameSize;
          }
          break;
        }
        case 33: {
          // RETURN
          if (this.openUpvalues !== null) {
            this.closeUpvalues(base);
          }
          const b = inst & 0x1ff;
          const count = b === 0 ? this.top - ra : b - 1;
          const { wanted, returnBase } = frame;
          const total = wanted < 0 ? count : wanted;
          for (let i = 0; i < total; i++) {
            R[returnBase + i] = i < count ? R[ra + i] : undefined;
          }
          this.top = returnBase + total;
          this.leave();
          if (this.depth === stop) {
            this.nested--;
            meter.nesting--;
            return;
          }
          frame = this.frame;
          fn = frame.fn;
          proto = fn.proto!;
          code = proto.code;
          K = proto.constants;
          cache = proto.cache;
          base = frame.localBase;
          pc = frame.pc;
          if (proto.clearsRegisters) {
            this.clearFrom(this.top, base + proto.frameSize);
          }
          if (wanted >= 0) {
            this.top = base + proto.frameSize;
          }
          break;
        }
        case 34: {
          // FORLOOP
          const step = R[ra + 2] as number;
          const index = (R[ra] as number) + step;
          const limit = R[ra + 1];
          if (typeof limit !== 'number') {
            throw this.error('for statement limit must be a number');
          }
          R[ra] = index;
          if (step > 0 ? index <= limit : index >= limit) {
            const distance = (inst & 0x3ffff) - SBX_OFFSET;
            pc += distance;
            R[ra + 3] = index;
            meter.fuel += distance;
            if (meter.fuel < 0) {
              refuel();
            }
          } else if (proto.clearsRegisters) {
            this.clearFrom(ra + 1, base + proto.frameSize);
          }
          break;
        }
        case 35: {
          // FORPREP
          const init = R[ra];
          const step = R[ra + 2];
          if (typeof init !== 'number') {
            throw this.error('for statement init must be a number');
          }
          if (typeof step !== 'number') {
            throw this.error('for statement step must be a number');
          }
          R[ra] = init - step;
          pc += (inst & 0x3ffff) - SBX_OFFSET;
          break;
        }
        case 36: {
          // TFORLOOP
          const iterator = R[ra];
          const table = R[ra + 1];
          const wanted = (inst >>> 9) & 0x1ff;
          let first: LuaValue;
          if (iterator === PAIRS_NEXT && table instanceof LuaTable) {
            const position = table.nextPosition(table.positionOf(R[ra + 2]));
            if (position >= 0) {
              first = table.keyAt(position);
              R[ra + 4] = table.valueAt(position);
              for (let i = 2; i < wanted; i++) {
                R[ra + 3 + i] = undefined;
              }
            }
          } else {
            R[ra + 5] = R[ra + 2];
            R[ra + 4] = table;
            R[ra + 3] = iterator;
            this.top = ra + 6;
            this.call(2, wanted, ra + 3);
            first = R[ra + 3];
            if (proto.clearsRegisters) {
              this.clearFrom(ra + 3 + wanted, base + proto.frameSize);
            }
            this.top = base + proto.frameSize;
          }
          if (first === undefined) {
            pc++;
            break;
          }
          R[ra + 3] = first;
          R[ra + 2] = first;
          const distance = (code[pc]! & 0x3ffff) - SBX_OFFSET;
          pc += distance + 1;
          meter.fuel += distance;
          if (meter.fuel < 0) {
            refuel();
          }
          break;
        }
        case 37: {
          // SETLIST
          const table = R[ra] as LuaTable;
          const b = inst & 0x1ff;
          const count = b === 0 ? this.top - ra - 1 : b;
          const offset = (((inst >>> 9) & 0x1ff) - 1) * FIELDS_PER_FLUSH;
          for (let i = 1; i <= count; i++) {
            table.setIndex(offset + i, R[ra + i]);
          }
          this.top = base + proto.frameSize;
          break;
        }
        case 38: // CLOSE
          this.closeUpvalues(ra);
          break;
        case 39: {
          // CLOSURE
          const inner = proto.prototypes[inst & 0x3ffff]!;
          const upvalues: Upvalue[] = [];
          chargeBytes(96 + inner.numUpvalues * 64);
          for (let i = 0; i < inner.numUpvalues; i++) {
            const source = code[pc++]!;
            const at = source & 0x1ff;
            upvalues.push(source >>> 26 === 0 ? this.findUpvalue(base + at) : fn.upvalues[at]!);
          }
          R[ra] = new LuaFunction(inner, null, fn.env, upvalues);
          break;
        }
        case 40: {
          // VARARG
          const first = frame.base + proto.numParameters + 1;
          const available = Math.max(0, frame.argCount - proto.numParameters);
          const b = inst & 0x1ff;
          const count = b === 0 ? available : b - 1;
          if (ra + count > MAX_REGISTERS) {
            throw this.error('registry overflow');
          }
          while (R.length < ra + count) {
            R.push(undefined);
          }
          for (let i = 0; i < count; i++) {
            R[ra + i] = i < available ? R[first + i] : undefined;
          }
          if (proto.clearsRegisters) {
            this.clearFrom(ra + count, base + proto.frameSize);
          }
          if (b === 0) {
            this.top = ra + count;
          }
          break;
        }
        default: // NOP
          break;
      }
    }
  }

  /**
   * Replaces the running frame by one for the Lua function in register `at`, so that tail calls do not use up the
   * stack. Returns false if it is not a Lua function.
   */
  private replaceFrame(frame: CallFrame, at: number, argCount: number): boolean {
    const { registers } = this;
    const callee = registers[at];
    const handler = callee instanceof LuaFunction ? callee : this.metaField(callee, '__call');
    if (!(handler instanceof LuaFunction)) {
      throw this.error('attempt to call a non-function object');
    }
    const { proto } = handler;
    if (proto === null) {
      return false;
    }
    let count = argCount;
    const from = at + 1;
    const to = frame.base + 1;
    let offset = 0;
    if (handler !== callee) {
      // `__call` receives the called object as first argument.
      registers[at] = callee;
      offset = 1;
      count++;
    }
    // Moves the arguments before clearing registers for the new function; `from - offset` is never below `to`.
    for (let i = 0; i < count; i++) {
      registers[to + i] = registers[from - offset + i];
    }
    registers[frame.base] = handler;
    const first = this.prepareRegisters(proto, to, count);
    frame.fn = handler;
    frame.pc = 0;
    frame.localBase = first;
    frame.argCount = count;
    frame.tailCalls++;
    this.top = first + proto.frameSize;
    return true;
  }
}

const ARITHMETIC_EVENTS = ['add', 'sub', 'mul', 'div', 'mod', 'pow'] as const;

const isConcatenable = (value: LuaValue): value is string | number =>
  typeof value === 'string' || typeof value === 'number';
const concatText = (value: string | number): string =>
  typeof value === 'string' ? value : formatNumber(value);

/** Everything but nil and false is true. */
export function isTruthy(value: LuaValue): boolean {
  return value !== undefined && value !== false;
}
