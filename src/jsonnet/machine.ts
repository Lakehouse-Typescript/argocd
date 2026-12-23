/**
 * Evaluates Jsonnet programs.
 *
 * The machine keeps its own stack of frames instead of using the JavaScript stack, so how deeply a program
 * may nest is only decided by the limit on stack frames that Jsonnet itself has. It alternates between two
 * steps: `evaluate` computes the current node or replaces it by a part of it that has to be known first, and
 * `resume` hands a computed value to the frame that waits for it.
 *
 * Methods that produce a value return `undefined` when the value is not available at once. In that case they
 * have set up the machine to compute it, and it goes to the frame on top of the stack at the time of the call.
 */
import v8 from 'node:v8';
import vm from 'node:vm';
import {
  type ApplyNode,
  type BinaryNode,
  type ErrorNode,
  type ImportNode,
  type IndexNode,
  type InSuperNode,
  LiteralNode,
  type LogicalNode,
  type Node,
  type ObjectNode,
  OP_AND,
  OP_APPLY,
  OP_ARRAY,
  OP_BINARY,
  OP_CONDITIONAL,
  OP_ELEMENT,
  OP_ERROR,
  OP_FUNCTION,
  OP_IMPORT,
  OP_IN_SUPER,
  OP_INDEX,
  OP_LITERAL,
  OP_LOCAL,
  OP_OBJECT,
  OP_OR,
  OP_OVERFLOW,
  OP_SELF,
  OP_SUPER_INDEX,
  OP_UNARY,
  OP_VAR,
  type SuperIndexNode,
} from './ast.ts';
import { JsonnetError, type JsonnetErrorKind } from './errors.ts';
import { JsonWriter, type Sink, scalarText } from './manifest.ts';
import { formatVerbose, truncateToInt64 } from './numbers.ts';
import { addValues, binaryOperation, unaryOperation } from './operators.ts';
import type { TraceElement } from './source.ts';
import { CodePoints, compareStrings, goQuote, quoteJson } from './text.ts';
import {
  type Cell,
  Environment,
  type FieldLocation,
  type FieldTemplate,
  JArray,
  JFunction,
  JObject,
  Layer,
  type LayerState,
  layersOf,
  ObjectShape,
  Thunk,
  typeOf,
  type Value,
} from './values.ts';

/**
 * A computation that needs values from the machine along the way. It yields the results of machine methods
 * such as `force` and gets the values back.
 */
export type Task<Result extends Value = Value> = Generator<Value | undefined, Result, Value>;

/** An argument that is passed by name. */
export interface NamedCell {
  readonly name: string;
  readonly cell: Cell;
}

/** Limits for a single evaluation. */
export interface Budget {
  /** Number of nested calls, like `--max-stack` of the command line tool. */
  readonly maxStack: number;
  readonly maxSteps: number;
  readonly deadlineMs: number;
  /** Heap memory that the evaluation may add. The memory limit of the process applies in any case. */
  readonly maxMemoryBytes: number;
}

/** What the machine needs to know about the program it runs. */
export interface Host {
  /** Evaluates an import. */
  load(machine: Machine, node: ImportNode): Value | undefined;
  /** The value of `std.extVar(name)`, or undefined if there is no such variable. */
  externalVariable(name: string): Cell | undefined;
  /** The value of `std.native(name)`, or undefined if there is no such function. */
  nativeFunction(name: string): JFunction | undefined;
  /** Receives the output of `std.trace`. */
  trace(message: string): void;
}

/** What a frame waits for. */
const FRAME_BINARY_LEFT = 0;
const FRAME_BINARY_RIGHT = 1;
const FRAME_LOGIC_LEFT = 2;
const FRAME_LOGIC_RIGHT = 3;
const FRAME_CONDITION = 4;
const FRAME_UNARY = 5;
const FRAME_INDEX_TARGET = 6;
const FRAME_INDEX = 7;
const FRAME_SUPER_INDEX = 8;
const FRAME_IN_SUPER = 9;
const FRAME_CALLEE = 10;
const FRAME_ERROR = 11;
const FRAME_FIELD_NAME = 12;
const FRAME_ARGUMENTS = 13;
const FRAME_TAILSTRICT = 14;
const FRAME_BODY = 15;
const FRAME_THUNK = 16;
const FRAME_FIELD = 17;
const FRAME_PLUS_RIGHT = 18;
const FRAME_PLUS_LEFT = 19;
const FRAME_PLUS_SUM = 20;
const FRAME_TASK = 21;
const FRAME_MANIFEST = 22;

/** The stack never gets this high in practice, because calls are limited. */
const MAX_FRAMES = 2_000_000;
/** Steps between two looks at the clock and the memory. */
const STEPS_PER_CHECK = 50_000;
/** Longest string the machine builds. Well below the limit of the JavaScript engine. */
export const MAX_STRING_LENGTH = 1 << 27;
/** The longest array for which V8 allocates the memory at once. */
const MAX_ARRAY_LENGTH = 1 << 25;
/** Strings up to this length are free to read. */
const SHORT_STRING = 1024;
/** Arrays up to this length are only noticed by the regular checks of the memory. */
const SHORT_ARRAY = 10_000;
const BYTES_PER_CELL = 16;
/** Share of the heap limit of the process that may be in use, with a reserve for steps that allocate a lot. */
const HEAP_SHARE = 0.8;
/** Share of that which is set aside for garbage, and the minimum in bytes. */
const GARBAGE_SHARE = 0.1;
const MIN_GARBAGE = 64 * 2 ** 20;

/** Frames are reused, so there is one class with room for everything that any kind of frame needs. */
class Frame {
  kind = 0;
  /** Whether the frame counts as a stack frame of the Jsonnet program. */
  isCall = false;
  /** Whether a call in tail position may replace the frame. */
  trimmable = false;
  /** Position of the next lower frame that is a call. */
  previousCall = 0;
  index = 0;
  /** Of a call: the place it was made from. Otherwise: the place that errors are reported for. */
  trace: TraceElement | null = null;
  node: Node | null = null;
  env: Environment | null = null;
  value: Value = null;
  thunk: Thunk | null = null;
  cells: Cell[] | null = null;
  callee: JFunction | null = null;
  object: JObject | null = null;
  location: FieldLocation | null = null;
  name = '';
  names: readonly string[] | null = null;
  fields: Map<string, FieldTemplate> | null = null;
  task: Task | null = null;
  sink: Sink | null = null;
}

/** Evaluating this node resumes the frame on top of the stack. */
const CONTINUE = new LiteralNode('', null);

const ASSERTIONS: TraceElement = { loc: 'Checking object assertions', context: undefined };

/** Executes one program. A machine that has thrown an error cannot be used any more. */
export class Machine {
  /** The place that a running library function was called from. Errors are reported for it. */
  trace: TraceElement = { loc: '', context: undefined };
  readonly text = new CodePoints();
  readonly host: Host;
  readonly maxStack: number;

  private readonly budget: Budget;
  private readonly frames: Frame[] = [];
  /** Number of frames in use. */
  private height = 0;
  private calls = 0;
  /** Position of the topmost frame that is a call, or -1. */
  private topCall = -1;
  private node: Node = CONTINUE;
  private env: Environment | null = null;

  private fuel = STEPS_PER_CHECK;
  private steps = 0;
  private readonly deadline: number;
  /** Heap size of the process that must not be exceeded by data that is in use. */
  private readonly heapLimit: number;
  /** Heap size at which garbage is collected to find out how much is in use. */
  private readonly collectAt: number;

  constructor(host: Host, budget: Budget) {
    this.host = host;
    this.budget = budget;
    this.maxStack = budget.maxStack;
    this.deadline = performance.now() + budget.deadlineMs;
    const available = HEAP_SHARE * v8.getHeapStatistics().heap_size_limit;
    // The distance between the limits makes sure that a program close to the limit does not spend all its time on
    // collecting garbage.
    const garbage = Math.max(MIN_GARBAGE, GARBAGE_SHARE * available);
    this.heapLimit = Math.min(usedMemory() + budget.maxMemoryBytes, available - garbage);
    this.collectAt = this.heapLimit + garbage;
  }

  /** Computes a value from start to finish. The argument is the result of another method of the machine. */
  run(start: Value | undefined): Value {
    let value = start;
    for (;;) {
      while (value === undefined) value = this.evaluate();
      if (this.height === 0) return value;
      this.height--;
      value = this.resume(this.frames[this.height]!, value);
    }
  }

  // Errors and budgets

  /** Stops the program with an error at the given place. */
  fail(reason: string, trace: TraceElement | null = this.trace, kind: JsonnetErrorKind = 'runtime'): never {
    const elements: TraceElement[] = [];
    for (let i = 0; i < this.height; i++) {
      const frame = this.frames[i]!;
      if (frame.isCall) elements.push(frame.trace!);
    }
    if (trace !== null) elements.push(trace);
    throw new JsonnetError(kind, reason, { trace: elements });
  }

  /** Accounts for work that takes time proportional to `units`. */
  charge(units: number): void {
    this.fuel -= units;
    if (this.fuel < 0) this.checkBudget();
  }

  /**
   * Accounts for an array before it is created. `count` is the number of elements that are added, `total` the
   * length of the array when it is put together in several steps.
   */
  chargeCells(count: number, bytesPerCell = BYTES_PER_CELL, total = count): void {
    if (total > MAX_ARRAY_LENGTH) {
      this.fail(`arrays are limited to ${MAX_ARRAY_LENGTH} elements`, this.trace, 'budget');
    }
    if (count > SHORT_ARRAY) this.checkMemory(count * bytesPerCell);
    // Copying elements is much cheaper than evaluating something.
    this.charge(1 + (count >> 4));
  }

  /**
   * Checks the length of a string before it is created. Concatenation itself is cheap in JavaScript; the
   * characters are only copied when they are read for the first time.
   */
  chargeText(length: number): void {
    if (length > MAX_STRING_LENGTH) {
      this.fail(`strings are limited to ${MAX_STRING_LENGTH} characters`, this.trace, 'budget');
    }
    this.charge(1);
  }

  /** Accounts for an operation that looks at all characters of a string. */
  chargeReading(text: string): void {
    if (text.length > SHORT_STRING) this.charge(text.length >> 4);
  }

  /** Makes sure that a number of bytes can be allocated. */
  private checkMemory(bytes: number): void {
    if (usedMemory() + bytes <= this.collectAt) return;
    // Much of the memory may be garbage, possibly from other work of the process.
    if (bytes <= this.heapLimit) {
      collectGarbage();
      if (usedMemory() + bytes <= this.heapLimit) return;
    }
    const megabytes = Math.round(Math.min(this.budget.maxMemoryBytes, this.heapLimit) / 2 ** 20);
    this.fail(`evaluation exceeds the memory limit of ${megabytes} MiB`, this.trace, 'budget');
  }

  private checkBudget(): void {
    this.steps += STEPS_PER_CHECK - this.fuel;
    this.fuel = STEPS_PER_CHECK;
    const { maxSteps, deadlineMs } = this.budget;
    if (this.steps > maxSteps)
      this.fail(`evaluation takes more than ${maxSteps} steps`, this.trace, 'budget');
    if (performance.now() > this.deadline) {
      this.fail(`evaluation takes longer than ${deadlineMs} ms`, this.trace, 'budget');
    }
    this.checkMemory(0);
  }

  // Types

  private unexpected(value: Value, expected: string, trace: TraceElement): never {
    this.fail(`Unexpected type ${typeOf(value)}, expected ${expected}`, trace);
  }

  expectNumber(value: Value, trace = this.trace): number {
    return typeof value === 'number' ? value : this.unexpected(value, 'number', trace);
  }

  expectString(value: Value, trace = this.trace): string {
    if (typeof value !== 'string') this.unexpected(value, 'string', trace);
    this.chargeReading(value);
    return value;
  }

  expectBoolean(value: Value, trace = this.trace): boolean {
    return typeof value === 'boolean' ? value : this.unexpected(value, 'boolean', trace);
  }

  expectArray(value: Value, trace = this.trace): JArray {
    return value instanceof JArray ? value : this.unexpected(value, 'array', trace);
  }

  expectObject(value: Value, trace = this.trace): JObject {
    return value instanceof JObject ? value : this.unexpected(value, 'object', trace);
  }

  expectFunction(value: Value, trace = this.trace): JFunction {
    return value instanceof JFunction ? value : this.unexpected(value, 'function', trace);
  }

  /** A number that is a 32-bit integer. */
  expectInteger(value: Value, trace = this.trace): number {
    const number = this.expectNumber(value, trace);
    if ((number | 0) !== number) {
      this.fail(`Expected an integer, but got ${formatVerbose(number)}`, trace);
    }
    return number | 0;
  }

  // Frames

  private push(kind: number): Frame {
    let frame = this.frames[this.height];
    if (frame === undefined) {
      if (this.height >= MAX_FRAMES) this.fail('evaluation is nested too deeply', this.trace, 'budget');
      frame = new Frame();
      this.frames.push(frame);
    }
    this.height++;
    frame.kind = kind;
    frame.isCall = false;
    return frame;
  }

  private pushNode(kind: number, node: Node, env: Environment | null): Frame {
    const frame = this.push(kind);
    frame.node = node;
    frame.env = env;
    return frame;
  }

  /** Adds a stack frame of the Jsonnet program. */
  private pushCall(kind: number, trace: TraceElement): Frame {
    if (this.calls >= this.maxStack) this.fail('max stack frames exceeded.', trace);
    const frame = this.push(kind);
    frame.isCall = true;
    frame.trimmable = false;
    frame.trace = trace;
    frame.previousCall = this.topCall;
    this.topCall = this.height - 1;
    this.calls++;
    return frame;
  }

  /** Bookkeeping for a call frame that has just been removed. */
  private endCall(frame: Frame): void {
    // The frame may have stopped being a call when a tail call took its place.
    if (!frame.isCall) return;
    this.topCall = frame.previousCall;
    this.calls--;
  }

  /** Drops the frame of the current function before a call in tail position, if it is marked for that. */
  private trimTail(): void {
    if (this.topCall < 0) return;
    const frame = this.frames[this.topCall]!;
    if (!frame.trimmable) return;
    this.endCall(frame);
    frame.isCall = false;
    if (this.frames[this.height - 1] === frame) this.height--;
  }

  private schedule(node: Node, env: Environment | null): undefined {
    this.node = node;
    this.env = env;
    return undefined;
  }

  // Evaluation

  /** Works on the current node until its value is known or a stack frame has to be entered. */
  private evaluate(): Value | undefined {
    let { node, env } = this;
    for (;;) {
      if (--this.fuel < 0) this.checkBudget();
      switch (node.op) {
        case OP_LITERAL:
          return node.value;
        case OP_VAR: {
          let scope = env!;
          for (let hops = node.hops; hops > 0; hops--) scope = scope.parent!;
          return this.force(scope.cells[node.slot]!, node);
        }
        case OP_INDEX: {
          const target = this.quick(node.target, env);
          if (target !== undefined) return this.finishIndex(node, env, target);
          this.pushNode(FRAME_INDEX_TARGET, node, env);
          node = node.target;
          continue;
        }
        case OP_APPLY: {
          const callee = this.quick(node.target, env);
          if (callee !== undefined) return this.apply(node, env, callee);
          this.pushNode(FRAME_CALLEE, node, env);
          node = node.target;
          continue;
        }
        case OP_BINARY: {
          const left = this.quick(node.left, env);
          if (left === undefined) {
            this.pushNode(FRAME_BINARY_LEFT, node, env);
            node = node.left;
            continue;
          }
          const right = this.quick(node.right, env);
          if (right !== undefined) return binaryOperation(this, node, left, right);
          this.pushNode(FRAME_BINARY_RIGHT, node, env).value = left;
          node = node.right;
          continue;
        }
        case OP_CONDITIONAL: {
          const condition = this.quick(node.condition, env);
          if (condition === undefined) {
            this.pushNode(FRAME_CONDITION, node, env);
            node = node.condition;
          } else {
            node = this.expectBoolean(condition, node) ? node.whenTrue : node.whenFalse;
          }
          continue;
        }
        case OP_SELF:
          return env!.self!;
        case OP_LOCAL: {
          let scope: Environment = env!;
          if (node.ownsLayout) {
            scope = new Environment(env, new Array<Cell>(node.layout!.size), scope.self, scope.superDepth);
          }
          const { bindings, base } = node;
          for (let i = 0; i < bindings.length; i++) {
            scope.cells[base + i] = this.delay(bindings[i]!.body, scope);
          }
          env = scope;
          node = node.body;
          continue;
        }
        case OP_OBJECT:
          if (node.shape !== undefined) return new JObject(new Layer(node.shape, env, node));
          return this.startObject(node, env);
        case OP_ARRAY:
          return new JArray(this.delayAll(node.elements, env));
        case OP_FUNCTION:
          return new JFunction(node, env, null);
        case OP_AND:
        case OP_OR: {
          const left = this.quick(node.left, env);
          if (left === undefined) {
            this.pushNode(FRAME_LOGIC_LEFT, node, env);
            node = node.left;
            continue;
          }
          if (this.expectBoolean(left, node) === (node.op === OP_OR)) return left;
          this.pushNode(FRAME_LOGIC_RIGHT, node, env);
          node = node.right;
          continue;
        }
        case OP_UNARY:
          this.pushNode(FRAME_UNARY, node, env);
          node = node.operand;
          continue;
        case OP_SUPER_INDEX:
          this.pushNode(FRAME_SUPER_INDEX, node, env);
          node = node.index;
          continue;
        case OP_IN_SUPER:
          this.pushNode(FRAME_IN_SUPER, node, env);
          node = node.index;
          continue;
        case OP_ERROR:
          this.pushNode(FRAME_ERROR, node, env);
          node = node.message;
          continue;
        case OP_IMPORT:
          this.trace = node;
          return this.host.load(this, node);
        case OP_ELEMENT:
          return this.invoke(node.callee, [node.index], [], false, node);
        case OP_OVERFLOW:
          return this.fail('overflow', node);
      }
    }
  }

  /** Continues the computation that waits in a frame. The frame has been removed from the stack. */
  private resume(frame: Frame, value: Value): Value | undefined {
    switch (frame.kind) {
      case FRAME_THUNK:
        this.endCall(frame);
        frame.thunk!.resolve(value);
        return value;
      case FRAME_BODY:
        this.endCall(frame);
        return value;
      case FRAME_FIELD:
        this.endCall(frame);
        return this.storeField(frame, value);
      case FRAME_BINARY_LEFT: {
        const node = frame.node as BinaryNode;
        const { env } = frame;
        const right = this.quick(node.right, env);
        if (right !== undefined) return binaryOperation(this, node, value, right);
        this.pushNode(FRAME_BINARY_RIGHT, node, env).value = value;
        return this.schedule(node.right, env);
      }
      case FRAME_BINARY_RIGHT:
        return binaryOperation(this, frame.node as BinaryNode, frame.value, value);
      case FRAME_CONDITION: {
        const { node, env } = frame;
        if (node!.op !== OP_CONDITIONAL) break;
        return this.schedule(this.expectBoolean(value, node) ? node.whenTrue : node.whenFalse, env);
      }
      case FRAME_LOGIC_LEFT: {
        const node = frame.node as LogicalNode;
        if (this.expectBoolean(value, node) === (node.op === OP_OR)) return value;
        const { env } = frame;
        this.pushNode(FRAME_LOGIC_RIGHT, node, env);
        return this.schedule(node.right, env);
      }
      case FRAME_LOGIC_RIGHT:
        return this.expectBoolean(value, frame.node!);
      case FRAME_UNARY: {
        const { node } = frame;
        if (node!.op !== OP_UNARY) break;
        return unaryOperation(this, node, value);
      }
      case FRAME_INDEX_TARGET:
        return this.finishIndex(frame.node as IndexNode, frame.env, value);
      case FRAME_INDEX:
        return this.index(frame.value, value, frame.node!);
      case FRAME_CALLEE:
        return this.apply(frame.node as ApplyNode, frame.env, value);
      case FRAME_SUPER_INDEX: {
        const node = frame.node as SuperIndexNode;
        const { self, superDepth } = frame.env!;
        return this.field(self!, superDepth + 1, this.expectString(value, node), node);
      }
      case FRAME_IN_SUPER: {
        const node = frame.node as InSuperNode;
        const { self, superDepth } = frame.env!;
        return self!.find(superDepth + 1, this.expectString(value, node)) !== undefined;
      }
      case FRAME_ERROR:
        return this.raise(frame.node as ErrorNode, value);
      case FRAME_FIELD_NAME:
        this.height++;
        this.addField(frame, value);
        return this.continueObject(frame);
      case FRAME_ARGUMENTS:
        this.height++;
        return this.continueArguments(frame);
      case FRAME_TAILSTRICT:
        this.height++;
        return this.continueTailstrict(frame);
      case FRAME_PLUS_RIGHT:
        this.height++;
        return this.addInherited(frame, value);
      case FRAME_PLUS_LEFT:
        this.height++;
        return this.addToField(frame, value);
      case FRAME_PLUS_SUM:
        this.endCall(frame);
        return this.storeField(frame, value);
      case FRAME_TASK:
        this.height++;
        return this.continueTask(frame, value);
      case FRAME_MANIFEST:
        this.height++;
        return this.continueManifest(frame, value);
    }
    throw new Error(`Unexpected frame ${frame.kind}`);
  }

  /** The value of an expression if it is simple and everything it depends on has been computed. */
  private quick(node: Node, env: Environment | null): Value | undefined {
    return node.peek === 0 ? undefined : this.peek(node, env);
  }

  private peek(node: Node, env: Environment | null): Value | undefined {
    switch (node.op) {
      case OP_LITERAL:
        return node.value;
      case OP_VAR: {
        let scope = env!;
        for (let hops = node.hops; hops > 0; hops--) scope = scope.parent!;
        const cell = scope.cells[node.slot];
        return cell instanceof Thunk ? cell.value : cell;
      }
      case OP_SELF:
        return env!.self!;
      case OP_INDEX: {
        const target = this.peek(node.target, env);
        if (target === undefined) return undefined;
        const index = node.name ?? this.peek(node.index, env);
        if (target instanceof JObject) return typeof index === 'string' ? target.peek(index) : undefined;
        if (target instanceof JArray && typeof index === 'number') {
          const cell = target.cells[Math.trunc(index)];
          return cell instanceof Thunk ? cell.value : cell;
        }
        return undefined;
      }
      case OP_BINARY: {
        const left = this.peek(node.left, env);
        if (left === undefined) return undefined;
        const right = this.peek(node.right, env);
        return right === undefined ? undefined : peekBinary(node, left, right);
      }
      case OP_AND:
      case OP_OR: {
        const left = this.peek(node.left, env);
        if (typeof left !== 'boolean') return undefined;
        if (left === (node.op === OP_OR)) return left;
        const right = this.peek(node.right, env);
        return typeof right === 'boolean' ? right : undefined;
      }
      case OP_UNARY: {
        const operand = this.peek(node.operand, env);
        if (node.operator === '!') return typeof operand === 'boolean' ? !operand : undefined;
        if (node.operator === '-') return typeof operand === 'number' ? -operand : undefined;
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * The value of an expression that can be created without evaluating anything else. A stack frame for it would
   * be removed before anybody could see it.
   */
  private immediate(start: Node, env: Environment | null): Value | undefined {
    if (this.calls >= this.maxStack) return undefined;
    for (let node = start; ; ) {
      if (node.peek !== 0) return this.peek(node, env);
      switch (node.op) {
        case OP_ARRAY:
          return new JArray(this.delayAll(node.elements, env));
        case OP_FUNCTION:
          return new JFunction(node, env, null);
        case OP_OBJECT:
          return node.shape === undefined ? undefined : new JObject(new Layer(node.shape, env, node));
        case OP_CONDITIONAL: {
          const condition = this.quick(node.condition, env);
          if (typeof condition !== 'boolean') return undefined;
          node = condition ? node.whenTrue : node.whenFalse;
          continue;
        }
        default:
          return undefined;
      }
    }
  }

  /** The value of a cell. */
  force(cell: Cell, trace: TraceElement = this.trace): Value | undefined {
    if (!(cell instanceof Thunk)) return cell;
    if (cell.value !== undefined) return cell.value;
    const { node, env } = cell;
    const value = this.immediate(node!, env);
    if (value !== undefined) {
      cell.resolve(value);
      return value;
    }
    this.pushCall(FRAME_THUNK, trace).thunk = cell;
    return this.schedule(node!, env);
  }

  /** A cell for an expression that may never be needed. */
  private delay(node: Node, env: Environment | null): Cell {
    if (node.peek !== 0) {
      const value = this.peek(node, env);
      if (value !== undefined) return value;
    } else if (node.op === OP_FUNCTION) {
      return new JFunction(node, env, null);
    }
    return new Thunk(node, env);
  }

  private delayAll(nodes: readonly Node[], env: Environment | null): Cell[] {
    const cells = new Array<Cell>(nodes.length);
    for (let i = 0; i < nodes.length; i++) cells[i] = this.delay(nodes[i]!, env);
    this.fuel -= nodes.length;
    return cells;
  }

  private raise(node: ErrorNode, value: Value): undefined {
    if (typeof value === 'string') this.fail(value, node);
    this.pushNode(FRAME_ERROR, node, null);
    const text = this.toText(value, node);
    if (text !== undefined) this.fail(text as string, node);
    return undefined;
  }

  // Objects

  /** Starts creating an object whose field names are not all known. */
  private startObject(node: ObjectNode, env: Environment | null): Value | undefined {
    const frame = this.pushNode(FRAME_FIELD_NAME, node, env);
    frame.fields = new Map();
    frame.index = 0;
    return this.continueObject(frame);
  }

  private continueObject(frame: Frame): Value | undefined {
    const node = frame.node as ObjectNode;
    const { env } = frame;
    while (frame.index < node.fields.length) {
      const { name } = node.fields[frame.index]!;
      const value = this.quick(name, env);
      if (value === undefined) return this.schedule(name, env);
      this.addField(frame, value);
    }
    this.height--;
    return new JObject(new Layer(new ObjectShape(frame.fields!), env, node));
  }

  private addField(frame: Frame, name: Value): void {
    const node = frame.node as ObjectNode;
    const template = node.templates[frame.index++]!;
    if (name === null) return;
    if (typeof name !== 'string') this.fail(`Field name must be string, got ${typeOf(name)}`, node);
    if (frame.fields!.has(name)) this.fail(duplicateField(name), node);
    frame.fields!.set(name, template);
  }

  /** The value of a field of an object. */
  field(object: JObject, from: number, name: string, trace: TraceElement = this.trace): Value | undefined {
    if (!object.assertsChecked) return this.start(this.fieldAfterAsserts(object, from, name), trace);
    if (from >= object.tree.size) this.fail('Attempt to use super when there is no super class.', trace);
    const location = object.find(from, name);
    if (location === undefined) this.fail(`Field does not exist: ${name}`, trace);
    const { field, layer, depth } = location;
    if (field.value !== undefined) return field.value;
    const state = object.state(depth);
    const known = state.values[field.slot];
    if (known !== undefined) return known;
    const body = field.body!;
    let env: Environment;
    if (field.env !== null) env = new Environment(field.env, [], object, depth);
    else env = state.env ?? this.enterLayer(object, layer, state, depth);
    if (field.plus) return this.extendField(object, location, env, name, trace);
    const value = this.immediate(body, env);
    if (value !== undefined) {
      state.values[field.slot] = value;
      return value;
    }
    const frame = this.pushCall(FRAME_FIELD, trace);
    frame.object = object;
    frame.location = location;
    return this.schedule(body, env);
  }

  private storeField(frame: Frame, value: Value): Value {
    const { field, depth } = frame.location!;
    frame.object!.state(depth).values[field.slot] = value;
    return value;
  }

  /** The environment of the fields of one layer, with the locals of the object. */
  private enterLayer(object: JObject, layer: Layer, state: LayerState, depth: number): Environment {
    const locals = layer.node?.locals ?? [];
    const env = new Environment(layer.env, new Array<Cell>(locals.length), object, depth);
    state.env = env;
    for (let i = 0; i < locals.length; i++) env.cells[i] = this.delay(locals[i]!.body, env);
    return env;
  }

  private *fieldAfterAsserts(object: JObject, from: number, name: string): Task {
    yield this.checkAsserts(object);
    return yield this.field(object, from, name);
  }

  /** Runs the asserts of an object unless that has been done. The resulting value means nothing. */
  checkAsserts(object: JObject, trace: TraceElement = this.trace): Value | undefined {
    if (object.assertsChecked) return null;
    // The asserts themselves use the object, and must find it usable.
    object.assertsChecked = true;
    return this.start(this.runAsserts(object), trace);
  }

  private *runAsserts(object: JObject): Task {
    for (const { layer, depth } of layersOf(object.tree)) {
      if (!layer.hasAsserts) continue;
      const state = object.state(depth);
      const env = state.env ?? this.enterLayer(object, layer, state, depth);
      for (const assert of layer.node!.asserts) {
        yield this.evaluateNode(assert, env, this.trace);
      }
    }
    return null;
  }

  /** Evaluates `name+: body`. */
  private extendField(
    object: JObject,
    location: FieldLocation,
    env: Environment,
    name: string,
    trace: TraceElement,
  ): undefined {
    const frame = this.pushCall(FRAME_PLUS_RIGHT, trace);
    frame.object = object;
    frame.location = location;
    frame.name = name;
    this.pushCall(FRAME_BODY, location.field.trace);
    return this.schedule(location.field.body!, env);
  }

  private addInherited(frame: Frame, right: Value): Value | undefined {
    const { depth, field } = frame.location!;
    const object = frame.object!;
    if (object.find(depth + 1, frame.name) === undefined) {
      this.height--;
      this.endCall(frame);
      return this.storeField(frame, right);
    }
    frame.kind = FRAME_PLUS_LEFT;
    frame.value = right;
    const left = this.field(object, depth + 1, frame.name, field.trace);
    return left === undefined ? undefined : this.addToField(frame, left);
  }

  private addToField(frame: Frame, left: Value): Value | undefined {
    frame.kind = FRAME_PLUS_SUM;
    const sum = addValues(this, left, frame.value, frame.location!.field.trace);
    if (sum === undefined) return undefined;
    this.height--;
    this.endCall(frame);
    return this.storeField(frame, sum);
  }

  // Indexing

  private finishIndex(node: IndexNode, env: Environment | null, target: Value): Value | undefined {
    const index = node.name ?? this.quick(node.index, env);
    if (index !== undefined) return this.index(target, index, node);
    this.pushNode(FRAME_INDEX, node, env).value = target;
    return this.schedule(node.index, env);
  }

  private index(target: Value, index: Value, trace: TraceElement): Value | undefined {
    if (target instanceof JObject) return this.field(target, 0, this.expectString(index, trace), trace);
    if (target instanceof JArray) {
      const { cells } = target;
      const position = this.position(index, cells.length, trace);
      return this.force(cells[position]!, trace);
    }
    if (typeof target === 'string') {
      const position = this.position(index, this.text.length(target), trace);
      return this.text.at(target, position);
    }
    this.fail(`Value non indexable: ${GO_TYPES[typeOf(target)]}`, trace);
  }

  private position(index: Value, length: number, trace: TraceElement): number {
    const position = truncateToInt64(this.expectNumber(index, trace));
    if (position >= 0 && position < length) return position;
    this.fail(`Index ${BigInt(position)} out of bounds, not within [0, ${length})`, trace);
  }

  // Calls

  private apply(node: ApplyNode, env: Environment | null, target: Value): Value | undefined {
    const callee = this.expectFunction(target, node);
    const { positional, named } = node;
    const cells = new Array<Cell>(callee.node?.layout?.size ?? positional.length);
    const code = callee.node;
    if (
      code?.simple &&
      named.length === 0 &&
      positional.length === code.parameters.length &&
      !node.tailstrict
    ) {
      for (let i = 0; i < positional.length; i++) cells[i] = this.delay(positional[i]!, env);
      if (node.tail) this.trimTail();
      return this.enterFunction(callee, cells, false, node);
    }
    const others = named.map(({ name, value }) => ({ name, cell: this.delay(value, env) }));
    const first = this.delayAll(positional, env);
    if (node.tail) this.trimTail();
    return this.invoke(callee, first, others, node.tailstrict, node);
  }

  /** Calls a function from a library function. */
  call(callee: JFunction, cells: Cell[]): Value | undefined {
    const code = callee.node;
    if (code?.simple && code.parameters.length === cells.length) {
      return this.enterFunction(callee, cells, false, this.trace);
    }
    return this.invoke(callee, cells, [], false, this.trace);
  }

  /** Calls a function with any combination of arguments. */
  invoke(
    callee: JFunction,
    positional: readonly Cell[],
    named: readonly NamedCell[],
    tailstrict: boolean,
    trace: TraceElement,
  ): Value | undefined {
    this.checkArguments(callee, positional, named, trace);
    if (callee.builtin !== null) return this.invokeBuiltin(callee, positional, named, trace);
    const code = callee.node!;
    const cells = new Array<Cell>(code.layout!.size);
    const env = functionEnvironment(callee, cells);
    const passed = new Map(named.map(({ name, cell }) => [name, cell]));
    code.parameters.forEach(({ name, defaultValue, slot }, i) => {
      const cell = i < positional.length ? positional[i] : passed.get(name);
      if (cell !== undefined) cells[slot] = cell;
      else if (defaultValue !== undefined && !(slot in cells)) cells[slot] = new Thunk(defaultValue, env);
    });
    if (!tailstrict) return this.enterBody(callee, env, false, trace);
    const frame = this.push(FRAME_TAILSTRICT);
    frame.callee = callee;
    frame.env = env;
    frame.trace = trace;
    frame.index = 0;
    return this.continueTailstrict(frame);
  }

  private checkArguments(
    callee: JFunction,
    positional: readonly Cell[],
    named: readonly NamedCell[],
    trace: TraceElement,
  ): void {
    const { parameters } = callee;
    if (positional.length > parameters.length) {
      const expected = `function expected ${parameters.length} positional argument(s)`;
      this.fail(`${expected}, but got ${positional.length}`, trace);
    }
    const accepted = new Set(parameters.map(({ name }) => name));
    const received = new Set(parameters.slice(0, positional.length).map(({ name }) => name));
    for (const { name } of named) {
      if (received.has(name)) this.fail(`Argument ${name} already provided`, trace);
      if (!accepted.has(name)) this.fail(`function has no parameter ${name}`, trace);
      received.add(name);
    }
    for (const { name, optional } of parameters) {
      if (!optional && !received.has(name)) this.fail(`Missing argument: ${name}`, trace);
    }
  }

  private enterFunction(
    callee: JFunction,
    cells: Cell[],
    trimmable: boolean,
    trace: TraceElement,
  ): Value | undefined {
    return this.enterBody(callee, functionEnvironment(callee, cells), trimmable, trace);
  }

  private enterBody(
    callee: JFunction,
    env: Environment,
    trimmable: boolean,
    trace: TraceElement,
  ): Value | undefined {
    const { body } = callee.node!;
    const value = this.immediate(body, env);
    if (value !== undefined) return value;
    this.pushCall(FRAME_BODY, trace).trimmable = trimmable;
    return this.schedule(body, env);
  }

  /** Evaluates the arguments of a `tailstrict` call and then calls the function. */
  private continueTailstrict(frame: Frame): Value | undefined {
    const { callee, env, trace } = frame;
    const { cells } = env!;
    const count = callee!.node!.parameters.length;
    while (frame.index < count) {
      const cell = cells[frame.index++];
      if (cell !== undefined && this.force(cell, trace!) === undefined) return undefined;
    }
    this.height--;
    return this.enterBody(callee!, env!, true, trace!);
  }

  private invokeBuiltin(
    callee: JFunction,
    positional: readonly Cell[],
    named: readonly NamedCell[],
    trace: TraceElement,
  ): Value | undefined {
    const { parameters, defaults } = callee.builtin!;
    const cells = new Array<Cell>(parameters.length);
    for (let i = 0; i < parameters.length; i++) {
      const passed = named.find(({ name }) => name === parameters[i]!.name);
      const argument =
        i < positional.length ? positional[i] : passed === undefined ? defaults[i] : passed.cell;
      if (argument !== undefined) cells[i] = argument;
    }
    const frame = this.push(FRAME_ARGUMENTS);
    frame.cells = cells;
    frame.trace = trace;
    frame.index = 0;
    frame.callee = callee;
    return this.continueArguments(frame);
  }

  /** Evaluates the arguments of a library function and then runs it. */
  private continueArguments(frame: Frame): Value | undefined {
    const { cells, trace } = frame;
    while (frame.index < cells!.length) {
      const cell = cells![frame.index++];
      if (cell !== undefined && this.force(cell, trace!) === undefined) return undefined;
    }
    this.height--;
    const values = new Array<Value>(cells!.length);
    for (let i = 0; i < values.length; i++) {
      const cell = cells![i]!;
      values[i] = cell instanceof Thunk ? cell.value! : cell;
    }
    this.trace = trace!;
    return frame.callee!.builtin!.run(this, values);
  }

  /** Evaluates an expression in a stack frame of its own. */
  evaluateNode(node: Node, env: Environment | null, trace: TraceElement): undefined {
    this.pushCall(FRAME_BODY, trace);
    return this.schedule(node, env);
  }

  // Tasks

  /** Runs a task and returns its result. */
  start(task: Task, trace: TraceElement = this.trace): undefined {
    const frame = this.push(FRAME_TASK);
    frame.task = task;
    frame.trace = trace;
    return this.schedule(CONTINUE, null);
  }

  private continueTask(frame: Frame, value: Value): Value | undefined {
    const task = frame.task!;
    this.trace = frame.trace!;
    for (let input = value; ; ) {
      const step = task.next(input);
      if (step.done) {
        this.height--;
        return step.value;
      }
      if (step.value === undefined) return undefined;
      input = step.value;
    }
  }

  // Manifestation

  /** The text of a value as the operator `+` and `std.toString` see it. */
  toText(value: Value, trace: TraceElement = this.trace): Value | undefined {
    return typeof value === 'string' ? value : this.manifest(value, new JsonWriter(false), trace);
  }

  /** Sends a value to a sink. The result is what the sink makes of it. */
  manifest(value: Value, sink: Sink, trace: TraceElement = this.trace): Value | undefined {
    if (value instanceof JArray || value instanceof JObject) {
      return this.continueManifest(this.openManifest(value, sink, true, trace), undefined);
    }
    this.manifestScalar(value, sink, trace);
    return sink.result();
  }

  private manifestScalar(value: Value, sink: Sink, trace: TraceElement | null): void {
    if (typeof value === 'object' && value !== null) this.unexpectedFunction(trace!);
    if (this.calls >= this.maxStack) this.fail('max stack frames exceeded.', trace);
    if (typeof value === 'string') this.chargeReading(value);
    sink.scalar(value);
  }

  private unexpectedFunction(trace: TraceElement): never {
    this.pushCall(FRAME_BODY, trace);
    this.fail("couldn't manifest function as JSON", null);
  }

  private openManifest(value: JArray | JObject, sink: Sink, isRoot: boolean, trace: TraceElement): Frame {
    const frame = this.pushCall(FRAME_MANIFEST, trace);
    frame.sink = sink;
    frame.value = isRoot;
    frame.index = 0;
    if (value instanceof JArray) {
      frame.cells = value.cells;
      frame.object = null;
    } else {
      frame.names = value.names(false);
      frame.object = value;
      // Negative while the asserts are being checked.
      if (!value.assertsChecked) frame.index = -1;
    }
    sink.open(value instanceof JArray);
    return frame;
  }

  /**
   * Goes on with the innermost array or object. The value belongs to the current element, or is undefined if
   * that has not been looked at.
   */
  private continueManifest(innermost: Frame, computed: Value | undefined): Value | undefined {
    let frame = innermost;
    let value = computed;
    for (;;) {
      if (frame.index < 0) {
        if (value === undefined) value = this.checkAsserts(frame.object!, ASSERTIONS);
        if (value === undefined) return undefined;
        frame.index = 0;
        value = undefined;
      }
      const sink = frame.sink!;
      if (value !== undefined) {
        if (typeof value !== 'object' || value === null) {
          if (this.calls >= this.maxStack) this.fail('max stack frames exceeded.', manifestTrace(frame));
          if (typeof value === 'string') this.chargeReading(value);
          sink.scalar(value);
          frame.index++;
        } else if (value instanceof JFunction) {
          this.unexpectedFunction(manifestTrace(frame));
        } else {
          frame = this.openManifest(value, sink, false, manifestTrace(frame));
        }
        value = undefined;
        continue;
      }
      const { index, object } = frame;
      if (index === (object === null ? frame.cells : frame.names)!.length) {
        sink.close();
        this.height--;
        this.endCall(frame);
        if (frame.value === true) return sink.result();
        frame = this.frames[this.height - 1]!;
        frame.index++;
        continue;
      }
      if (--this.fuel < 0) this.checkBudget();
      if (object === null) {
        sink.element();
        const cell = frame.cells![index]!;
        value = cell instanceof Thunk ? (cell.value ?? undefined) : cell;
        if (value === undefined) value = this.force(cell, manifestTrace(frame));
      } else {
        const name = frame.names![index]!;
        sink.member(name);
        value = object.peek(name);
        if (value === undefined) value = this.field(object, 0, name, manifestTrace(frame));
      }
      if (value === undefined) return undefined;
    }
  }
}

function usedMemory(): number {
  return v8.getHeapStatistics().used_heap_size;
}

let gc: (() => void) | undefined;

/** Runs a full garbage collection. The function for it only exists in contexts made while the flag is set. */
function collectGarbage(): void {
  if (gc === undefined) {
    v8.setFlagsFromString('--expose-gc');
    gc = vm.runInNewContext('gc') as () => void;
    v8.setFlagsFromString('--no-expose-gc');
  }
  gc();
}

function manifestTrace(frame: Frame): TraceElement {
  const { object, index } = frame;
  const loc = object === null ? `Array element ${index}` : `Field ${goQuote(frame.names![index]!)}`;
  return { loc, context: undefined };
}

function functionEnvironment(callee: JFunction, cells: Cell[]): Environment {
  const { env } = callee;
  return new Environment(env, cells, env!.self, env!.superDepth);
}

/** The message for an object that defines a field twice. */
export function duplicateField(name: string): string {
  return `Duplicate field name: ${quoteJson(name)}`;
}

/** Results of binary operators that need neither the machine nor an error message. */
function peekBinary({ operator }: BinaryNode, left: Value, right: Value): Value | undefined {
  if (typeof left === 'number' && typeof right === 'number') {
    let result: number;
    switch (operator) {
      case '+':
        result = left + right;
        break;
      case '-':
        result = left - right;
        break;
      case '*':
        result = left * right;
        break;
      case '/':
        result = left / right;
        break;
      case '<':
        return left < right;
      case '<=':
        return left <= right;
      case '>':
        return left > right;
      case '>=':
        return left >= right;
      case '==':
        return left === right;
      case '!=':
        return left !== right;
      default:
        return undefined;
    }
    return Number.isFinite(result) ? result : undefined;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    switch (operator) {
      case '+':
        return left.length + right.length < MAX_STRING_LENGTH ? left + right : undefined;
      case '==':
        return left === right;
      case '!=':
        return left !== right;
      case '<':
        return compareStrings(left, right) < 0;
      default:
        return undefined;
    }
  }
  if (operator !== '==' && operator !== '!=') return undefined;
  const isSimple = (value: Value): boolean => value === null || typeof value !== 'object';
  return isSimple(left) || isSimple(right) ? (left === right) === (operator === '==') : undefined;
}

/** Names that error messages use because go-jsonnet prints its internal types. */
const GO_TYPES = {
  null: '*jsonnet.valueNull',
  boolean: '*jsonnet.valueBoolean',
  number: '*jsonnet.valueNumber',
  function: '*jsonnet.valueFunction',
  string: '*jsonnet.valueFlatString',
  array: '*jsonnet.valueArray',
  object: '*jsonnet.valueObject',
};

/** Unquoted text of a value without parts. */
export function plainText(value: null | boolean | number | string): string {
  return typeof value === 'string' ? value : scalarText(value);
}
