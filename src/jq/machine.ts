/**
 * Runs the bytecode of `compiler.ts`.
 *
 * This is the backtracking machine of gojq. A generator leaves a fork behind for each alternative it has not
 * tried. The stacks are linked lists in arrays: returning to a fork restores an index and leaves the data alone.
 * Because of that no jq construct needs the JavaScript stack.
 */
import { Budget, type JqRunOptions } from './budget.ts';
import { type Bytecode, type Instruction, type NativeCall, OP } from './compiler.ts';
import { JqError } from './errors.ts';
import { Fault, faults } from './fault.ts';
import { ARRAY_ITEM_BYTES, OBJECT_ENTRY_BYTES, RangeCursor } from './operators.ts';
import { indexValue } from './paths.ts';
import { isObject, type JqObject, plain, setKey, sortedKeys } from './values.ts';

/** A stack whose older states stay readable: entries above `limit` may be overwritten, others may not. */
class Stack<T> {
  private readonly items: T[] = [];
  private readonly below: number[] = [];
  index = -1;
  limit = -1;

  push(item: T): void {
    const at = Math.max(this.index, this.limit) + 1;
    this.items[at] = item;
    this.below[at] = this.index;
    this.index = at;
  }

  pop(): T {
    const at = this.index;
    this.index = this.below[at] as number;
    return this.items[at] as T;
  }

  top(): T {
    return this.items[this.index] as T;
  }

  at(index: number): T {
    return this.items[index] as T;
  }

  /** Protects the current entries from being overwritten. */
  protect(): void {
    if (this.index > this.limit) this.limit = this.index;
  }
}

/** One running call. */
interface Frame {
  /** Scope id from the compiler; two calls of the same function have the same id. */
  id: number;
  /** Where the variables of this call start. */
  offset: number;
  /** Where to continue after the call. */
  pc: number;
  /** The frame to return to. */
  caller: number;
  /** The frame of the enclosing function. */
  outer: number;
}

/** A step of the path being recorded. `key` is `undefined` for the start of a path. */
interface PathStep {
  key: unknown;
  value: unknown;
  /** The suspended `expressionDepth`, for the start of a path. */
  depth: number;
}

/** A state to return to. */
interface Fork {
  pc: number;
  offset: number;
  expressionDepth: number;
  stackIndex: number;
  stackLimit: number;
  frameIndex: number;
  frameLimit: number;
  pathIndex: number;
  pathLimit: number;
}

/** A closure on the stack: code and the frame it was created in. */
class Closure {
  readonly pc: number;
  readonly frame: number;

  constructor(pc: number, frame: number) {
    this.pc = pc;
    this.frame = frame;
  }
}

/** The elements of a container that `.[]` has not visited yet. */
class ContainerCursor {
  readonly container: unknown[] | JqObject;
  /** The keys of an object; `undefined` for an array. */
  readonly keys: string[] | undefined;
  readonly length: number;
  position = 0;

  constructor(container: unknown[] | JqObject, keys: string[] | undefined) {
    this.container = container;
    this.keys = keys;
    this.length = keys === undefined ? (container as unknown[]).length : keys.length;
  }

  key(): string | number {
    return this.keys === undefined ? this.position : (this.keys[this.position] as string);
  }

  value(): unknown {
    return (this.container as Record<string | number, unknown>)[this.key()] ?? null;
  }
}

/** Set where an error has ended an iteration, so that it is not reported twice. */
const EXHAUSTED = Symbol('exhausted');

/** Variables that may be live at once, per level of the allowed call depth. */
const VARIABLES_PER_LEVEL = 16;

/** Copies an array or object of the program. */
function cloneConstant(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneConstant);
  if (!isObject(value)) return value;
  const copy: JqObject = {};
  for (const key of Object.keys(value)) setKey(copy, key, cloneConstant(value[key]));
  return copy;
}

/** The outputs of one run, computed on demand. */
export class Machine implements IterableIterator<unknown> {
  private readonly code: readonly Instruction[];
  private readonly canDuplicate: boolean;
  private readonly decodesJson: boolean;
  private readonly budget: Budget;
  private readonly stack = new Stack<unknown>();
  private readonly frames = new Stack<Frame>();
  private readonly paths = new Stack<PathStep>();
  private readonly forks: Fork[] = [];
  private readonly variables: unknown[] = [];
  /** End of the variables in use. */
  private offset = 0;
  /** Above 0 while a condition or index is evaluated, which is not part of the path. */
  private expressionDepth = 0;
  private nextLabel = 0;
  private started = false;
  private finished = false;

  constructor(program: Bytecode, input: unknown, options: JqRunOptions | undefined) {
    this.canDuplicate = program.canDuplicate;
    this.decodesJson = program.decodesJson;
    this.budget = new Budget(options);
    this.stack.push(input === undefined ? null : input);
    // The caller may change an output, so each run gets its own containers.
    const code = program.containers.length === 0 ? program.code : program.code.slice();
    for (const pc of program.containers) {
      const instruction = code[pc] as Instruction;
      code[pc] = { ...instruction, value: cloneConstant(instruction.value) };
    }
    this.code = code;
  }

  [Symbol.iterator](): this {
    return this;
  }

  next(): IteratorResult<unknown, undefined> {
    if (this.finished) return { done: true, value: undefined };
    try {
      const isFirst = !this.started;
      this.started = true;
      const output = this.run(isFirst);
      if (output !== EXHAUSTED) {
        if (this.canDuplicate) this.checkSize(output);
        return { done: false, value: this.decodesJson ? this.forgetSpelling(output) : output };
      }
      this.finish();
      return { done: true, value: undefined };
    } catch (error) {
      this.finish();
      if (error instanceof RangeError) {
        throw new JqError('budget', 'jq program handled a value that is too large or nested too deeply');
      }
      throw error;
    }
  }

  return(): IteratorResult<unknown, undefined> {
    this.finish();
    return { done: true, value: undefined };
  }

  private finish(): void {
    this.finished = true;
    this.forks.length = 0;
    this.variables.length = 0;
  }

  /**
   * Charges for every value of an output. Values are shared, not copied, so a short program can build a value
   * that takes forever to print, such as a list that contains the same list twice, sixty levels deep.
   */
  private checkSize(value: unknown): void {
    this.budget.step(1);
    if (Array.isArray(value)) {
      for (const item of value) this.checkSize(item);
    } else if (isObject(value)) {
      for (const key of Object.keys(value)) this.checkSize(value[key]);
    }
  }

  /** Replaces every `SpelledNumber` in an output by its number, copying the containers around it. */
  private forgetSpelling(value: unknown): unknown {
    this.budget.step(1);
    if (Array.isArray(value)) {
      const items = value.map((item) => this.forgetSpelling(item));
      return items.every((item, i) => item === value[i]) ? value : items;
    }
    if (!isObject(value)) return plain(value);
    let result = value;
    for (const key of Object.keys(value)) {
      const item = this.forgetSpelling(value[key]);
      if (item === value[key]) continue;
      if (result === value) result = { ...value };
      setKey(result, key, item);
    }
    return result;
  }

  private toError(fault: Fault): JqError {
    const { kind, message, value } = fault.kind === 'uncaught' ? (fault.value as Fault) : fault;
    return new JqError(kind === 'halt' ? 'halt' : 'runtime', message, this.forgetSpelling(value));
  }

  private fork(pc: number): void {
    const { stack, frames, paths, forks } = this;
    forks.push({
      pc,
      offset: this.offset,
      expressionDepth: this.expressionDepth,
      stackIndex: stack.index,
      stackLimit: stack.limit,
      frameIndex: frames.index,
      frameLimit: frames.limit,
      pathIndex: paths.index,
      pathLimit: paths.limit,
    });
    stack.protect();
    frames.protect();
    paths.protect();
    this.budget.checkDepth(forks.length);
  }

  /** Goes back to the last fork and returns its position, or -1 when there is none. */
  private backtrack(): number {
    const fork = this.forks.pop();
    if (fork === undefined) return -1;
    const { stack, frames, paths } = this;
    this.offset = fork.offset;
    this.expressionDepth = fork.expressionDepth;
    stack.index = fork.stackIndex;
    stack.limit = fork.stackLimit;
    frames.index = fork.frameIndex;
    frames.limit = fork.frameLimit;
    paths.index = fork.pathIndex;
    paths.limit = fork.pathLimit;
    return fork.pc;
  }

  private popFrame(): Frame {
    const { frames } = this;
    const isFree = frames.index > frames.limit;
    const frame = frames.pop();
    if (isFree) this.offset = frame.offset;
    return frame;
  }

  /** The position of a variable of the innermost call with the given scope id. */
  private variable(id: number, index: number): number {
    const { frames } = this;
    let frame = frames.at(frames.index);
    while (frame.id !== id) frame = frames.at(frame.outer);
    return frame.offset + index;
  }

  private get tracksPath(): boolean {
    return this.paths.index >= 0 && this.expressionDepth === 0;
  }

  /** True when `value` is the value at the end of the path recorded so far. */
  private isOnPath(value: unknown): boolean {
    const { value: expected } = this.paths.top();
    if (value === expected) return true;
    if (Array.isArray(value)) return value.length === 0 && Array.isArray(expected) && expected.length === 0;
    return Number.isNaN(value) && Number.isNaN(expected);
  }

  private record(key: unknown, value: unknown): void {
    this.paths.push({ key, value, depth: 0 });
  }

  private takePath(): unknown[] {
    const keys: unknown[] = [];
    let step = this.paths.pop();
    while (step.key !== undefined) {
      keys.push(step.key);
      step = this.paths.pop();
    }
    this.expressionDepth = step.depth;
    this.budget.allocate(keys.length * ARRAY_ITEM_BYTES);
    return keys.reverse();
  }

  private makeObject(count: number): JqObject | Fault {
    const { stack } = this;
    // Go checks the last key first.
    const pairs: [key: unknown, value: unknown][] = [];
    for (let i = 0; i < count; i++) {
      const value = stack.pop();
      const key = stack.pop();
      if (typeof key !== 'string') return faults.keyNotString(key);
      pairs.push([key, value]);
    }
    this.budget.allocate(count * OBJECT_ENTRY_BYTES);
    const object: JqObject = {};
    for (const [key, value] of pairs.reverse()) setKey(object, key as string, value);
    return object;
  }

  /** Runs a native call; the result is on the stack unless a fault is returned. */
  private callNative(call: NativeCall): Fault | undefined {
    const { stack } = this;
    const take = (): unknown => (call.keepsSpelling === true ? stack.pop() : plain(stack.pop()));
    const v = take();
    const a = call.argCount > 0 ? take() : undefined;
    const b = call.argCount > 1 ? take() : undefined;
    const c = call.argCount > 2 ? take() : undefined;
    const result = call.run(this.budget, v, a, b, c);
    if (result instanceof Fault) return result;
    stack.push(result);
    if (call.path === 'none' || !this.tracksPath) return undefined;
    const target = call.path === 'getpath' ? v : a;
    if (!this.isOnPath(target)) return faults.invalidPath(target);
    if (call.path === 'index') this.record(b, result);
    else if (call.path === 'slice') this.record({ start: c, end: b }, result);
    else for (const key of a as unknown[]) this.record(key, result);
    return undefined;
  }

  /** Starts `.[]` on a value. Returns false when there is nothing to iterate. */
  private iterate(pc: number, value: unknown): boolean | Fault {
    const { stack } = this;
    if (value instanceof RangeCursor) {
      const next = value.next();
      if (next === undefined) return false;
      stack.push(value);
      this.fork(pc);
      stack.pop();
      stack.push(next);
      return true;
    }
    let cursor: ContainerCursor;
    if (value instanceof ContainerCursor) {
      cursor = value;
    } else {
      if (!Array.isArray(value) && !isObject(value)) return faults.cannotIterate(value);
      if (this.tracksPath && !this.isOnPath(value)) return faults.invalidPathIteration(value);
      if (Array.isArray(value)) {
        cursor = new ContainerCursor(value, undefined);
      } else {
        const keys = sortedKeys(value);
        this.budget.step(keys.length);
        cursor = new ContainerCursor(value, keys);
      }
      if (cursor.length === 0) return false;
    }
    const key = cursor.key();
    const item = cursor.value();
    cursor.position++;
    if (cursor.position < cursor.length) {
      stack.push(cursor);
      this.fork(pc);
      stack.pop();
    }
    stack.push(item);
    if (this.tracksPath) this.record(key, item);
    return true;
  }

  /** Runs to the next output, or returns {@link EXHAUSTED}. Throws when an error is not caught. */
  private run(isFirst: boolean): unknown {
    const { code, stack, frames, paths, variables, budget } = this;
    let pc = 0;
    /** The state of a call: where to return to, or -1 to replace the current call. */
    let returnTo = code.length - 1;
    let callee = -1;
    let fault: Fault | undefined;
    let isBacktracking = !isFirst;

    for (;;) {
      if (isBacktracking) {
        pc = this.backtrack();
        if (pc < 0) {
          if (fault === undefined) return EXHAUSTED;
          throw this.toError(fault);
        }
      }
      const { op, a, b, value } = code[pc] as Instruction;
      budget.step(1);
      switch (op) {
        case OP.nop:
          break;
        case OP.push:
          stack.push(value);
          break;
        case OP.pop:
          stack.pop();
          break;
        case OP.dup:
          stack.push(stack.top());
          break;
        case OP.const:
          stack.pop();
          stack.push(value);
          break;
        case OP.load:
          stack.push(variables[this.variable(a, b)]);
          break;
        case OP.store:
          variables[this.variable(a, b)] = stack.pop();
          break;
        case OP.object: {
          const object = this.makeObject(a);
          if (object instanceof Fault) {
            fault = object;
            isBacktracking = true;
            continue;
          }
          stack.push(object);
          break;
        }
        case OP.append: {
          const at = this.variable(a, b);
          const array = variables[at] as unknown[];
          budget.allocate(ARRAY_ITEM_BYTES);
          // The empty array is a constant of the program.
          if (array.length === 0) variables[at] = [stack.pop()];
          else array.push(stack.pop());
          break;
        }
        case OP.fork:
          if (isBacktracking) {
            if (fault !== undefined) continue;
            isBacktracking = false;
            pc = a;
            continue;
          }
          this.fork(pc);
          break;
        case OP.forkTryBegin:
          if (isBacktracking) {
            if (fault === undefined) continue;
            if (fault.kind === 'uncaught') {
              fault = fault.value as Fault;
              continue;
            }
            if (fault.kind === 'break' || fault.kind === 'halt') continue;
            stack.pop();
            stack.push(fault.kind === 'value' ? fault.value : fault.message);
            fault = undefined;
            isBacktracking = false;
            pc = a;
            continue;
          }
          this.fork(pc);
          break;
        case OP.forkTryEnd:
          if (isBacktracking) {
            if (fault !== undefined) fault = faults.uncaught(fault);
            continue;
          }
          this.fork(pc);
          break;
        case OP.forkAlt:
          if (isBacktracking) {
            if (fault === undefined) continue;
            fault = undefined;
            isBacktracking = false;
            pc = a;
            continue;
          }
          this.fork(pc);
          break;
        case OP.forkLabel:
          if (isBacktracking) {
            const label = stack.pop();
            if (fault?.kind === 'break' && fault.value === label) fault = undefined;
            continue;
          }
          stack.push(this.nextLabel);
          this.fork(pc);
          stack.pop();
          variables[this.variable(a, b)] = this.nextLabel++;
          break;
        case OP.backtrack:
          isBacktracking = true;
          continue;
        case OP.jump:
          pc = a;
          continue;
        case OP.jumpIfNot: {
          const condition = stack.pop();
          if (condition === null || condition === false) {
            pc = a;
            continue;
          }
          break;
        }
        case OP.index:
        case OP.indexArray: {
          const target = stack.pop();
          const result =
            op === OP.indexArray && target !== null && !Array.isArray(target)
              ? faults.expectedArray(target)
              : indexValue(budget, target, value);
          if (result instanceof Fault) {
            fault = result;
            isBacktracking = true;
            continue;
          }
          stack.push(result);
          if (this.tracksPath) {
            if (!this.isOnPath(target)) {
              fault = faults.invalidPath(target);
              isBacktracking = true;
              continue;
            }
            this.record(value, result);
          }
          break;
        }
        case OP.native:
          fault = this.callNative(value as NativeCall);
          if (fault !== undefined) {
            isBacktracking = true;
            continue;
          }
          break;
        case OP.call:
          returnTo = pc;
          callee = frames.index;
          pc = a;
          continue;
        case OP.callRec:
          returnTo = -1;
          callee = frames.index;
          pc = a;
          continue;
        case OP.pushClosure:
          stack.push(new Closure(a, frames.index));
          break;
        case OP.callClosure: {
          const closure = stack.pop() as Closure;
          returnTo = pc;
          callee = closure.frame;
          pc = closure.pc;
          continue;
        }
        case OP.scope: {
          let caller = frames.index;
          if (callee === caller && returnTo < 0) {
            const replaced = this.popFrame();
            returnTo = replaced.pc;
            caller = replaced.caller;
          }
          let outer = callee;
          if (outer >= 0) {
            const frame = frames.at(outer);
            if (frame.id === a) outer = frame.outer;
          }
          frames.push({ id: a, offset: this.offset, pc: returnTo, caller, outer });
          this.offset += b;
          budget.checkDepth(frames.index);
          budget.checkDepth(this.offset / VARIABLES_PER_LEVEL);
          while (variables.length < this.offset) variables.push(null);
          break;
        }
        case OP.ret: {
          const frame = this.popFrame();
          frames.index = frame.caller;
          pc = frame.pc;
          if (frames.index < 0) return stack.pop();
          break;
        }
        case OP.iterate: {
          if (fault !== undefined) continue;
          isBacktracking = false;
          const result = this.iterate(pc, stack.pop());
          if (result !== true) {
            if (result !== false) fault = result;
            isBacktracking = true;
            continue;
          }
          break;
        }
        case OP.expBegin:
          this.expressionDepth++;
          break;
        case OP.expEnd:
          this.expressionDepth--;
          break;
        case OP.pathBegin:
          paths.push({ key: undefined, value: stack.top(), depth: this.expressionDepth });
          this.expressionDepth = 0;
          break;
        case OP.pathEnd: {
          stack.pop();
          const end = stack.pop();
          if (!this.isOnPath(end)) {
            fault = faults.invalidPath(end);
            isBacktracking = true;
            continue;
          }
          stack.push(this.takePath());
          break;
        }
        default:
          throw new Error(`unknown jq instruction ${op}`);
      }
      pc++;
    }
  }
}
