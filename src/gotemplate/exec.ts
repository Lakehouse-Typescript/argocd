/** Executes the syntax tree of a template; follows `text/template/exec.go`. */

import { ArgoError } from '../errors.ts';
import { BUILTINS, callFunction, printable } from './builtins.ts';
import { BudgetError, type CallContext } from './context.ts';
import { sprint, sprintf } from './fmt.ts';
import type { FunctionMap } from './functions.ts';
import {
  type BranchNode,
  type CommandNode,
  type IdentifierNode,
  type ListNode,
  type Node,
  type NumberNode,
  nodeLocation,
  nodeText,
  type Operand,
  type PipeNode,
  type Source,
  type TemplateNode,
} from './nodes.ts';
import { quote } from './strconv.ts';
import { intMethod } from './time.ts';
import {
  ANY,
  canBeNil,
  GoError,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  goInt,
  isEmpty,
  isExported,
  kindOf,
  kindOfType,
  Ref,
  typeOf,
  type Value,
  zeroValue,
} from './values.ts';

/** Go allows 100,000 nested template calls, and 1,000 on platforms with small stacks. */
const MAX_TEMPLATE_DEPTH = 1000;

/** A call costs one step for this many characters in its arguments, because most functions read all of them. */
const CHARACTERS_PER_STEP = 8;

/** What a map gives for a key it does not have. */
export type MissingKey = 'invalid' | 'zero' | 'error';

/** One definition, with the text it comes from. */
export interface Definition {
  readonly source: Source;
  readonly root: ListNode;
}

/** The definitions of a template and how they run. */
export interface Program {
  readonly definitions: ReadonlyMap<string, Definition>;
  readonly functions: FunctionMap;
  readonly missingKey: MissingKey;
}

/** An error of the template author, positioned in the template. */
export class ExecutionError extends ArgoError {
  constructor(message: string) {
    super('TEMPLATE_FAILED', message);
  }
}

/** Stands for "no value was piped into this command", which is not the same as a piped nil. */
const NOTHING = Symbol('nothing');
type Final = Ref | typeof NOTHING;

type Jump = 'break' | 'continue' | undefined;

interface Variable {
  readonly name: string;
  value: Ref;
}

/** Collects the output of one execution. */
interface Output {
  readonly parts: string[];
  length: number;
}

/** Runs `definition`, which errors call `name`, on `data` and returns the text it prints. */
export function execute(
  program: Program,
  name: string,
  definition: Definition,
  data: Value,
  context: CallContext,
): string {
  const output: Output = { parts: [], length: 0 };
  new Execution(program, name, definition, Ref.of(data), context, output, 0).run();
  return output.parts.join('');
}

/** The state of one template while it runs: `state` in Go. */
class Execution {
  readonly #program: Program;
  readonly #name: string;
  readonly #definition: Definition;
  readonly #dot: Ref;
  readonly #context: CallContext;
  readonly #output: Output;
  readonly #depth: number;
  readonly #variables: Variable[];
  /** Where errors are reported. */
  #node: Node;

  constructor(
    program: Program,
    name: string,
    definition: Definition,
    dot: Ref,
    context: CallContext,
    output: Output,
    depth: number,
  ) {
    this.#program = program;
    this.#name = name;
    this.#definition = definition;
    this.#dot = dot;
    this.#context = context;
    this.#output = output;
    this.#depth = depth;
    this.#variables = [{ name: '$', value: dot }];
    this.#node = definition.root;
  }

  run(): void {
    this.#walk(this.#dot, this.#definition.root);
  }

  #fail(message: string): never {
    const { source } = this.#definition;
    const at = nodeLocation(this.#node, source);
    throw new ExecutionError(
      `template: ${at}: executing ${quote(this.#name)} at <${nodeText(this.#node, source)}>: ${message}`,
    );
  }

  #show(node: Node): string {
    return nodeText(node, this.#definition.source);
  }

  /** The value as `%v` prints it. */
  #print(ref: Ref): string {
    if (!ref.valid) return '<invalid reflect.Value>';
    return sprintf(this.#context.budget, '%v', [ref.value]);
  }

  #write(text: string): void {
    this.#output.length += text.length;
    this.#context.budget.text(this.#output.length);
    this.#output.parts.push(text);
  }

  #setVariable(name: string, value: Ref): void {
    const variable = this.#variables.findLast((v) => v.name === name);
    if (variable === undefined) this.#fail(`undefined variable: ${name}`);
    variable.value = value;
  }

  #walk(dot: Ref, node: Node): Jump {
    this.#node = node;
    this.#context.budget.spend(1);
    switch (node.kind) {
      case 'text':
        this.#write(node.text);
        return undefined;
      case 'action': {
        const value = this.#pipeline(dot, node.pipe);
        if (node.pipe.variables.length === 0) this.#printValue(node, value);
        return undefined;
      }
      case 'list':
        for (const child of node.nodes) {
          const jump = this.#walk(dot, child);
          if (jump !== undefined) return jump;
        }
        return undefined;
      case 'if':
      case 'with':
        return this.#ifOrWith(dot, node);
      case 'range':
        return this.#range(dot, node);
      case 'break':
      case 'continue':
        return node.kind;
      case 'template':
        this.#template(dot, node);
        return undefined;
      default:
        return this.#fail(`unknown node: ${this.#show(node)}`);
    }
  }

  #ifOrWith(dot: Ref, node: BranchNode): Jump {
    const mark = this.#variables.length;
    const value = this.#pipeline(dot, node.pipe);
    let jump: Jump;
    if (!isEmpty(value.value)) jump = this.#walk(node.kind === 'with' ? value : dot, node.list);
    else if (node.elseList !== undefined) jump = this.#walk(dot, node.elseList);
    this.#variables.length = mark;
    return jump;
  }

  #range(dot: Ref, node: BranchNode): Jump {
    const outer = this.#variables.length;
    const ref = this.#pipeline(dot, node.pipe);
    const { value } = ref;
    const { variables, isAssign } = node.pipe;
    const mark = this.#variables.length;

    /** Runs the body once; the result says whether to go on. */
    const iterate = (index: Ref, element: Ref): boolean => {
      this.#context.budget.spend(1);
      if (variables.length > 0) {
        const [first, second] = variables as [string, string | undefined];
        if (isAssign) {
          this.#setVariable(first, second === undefined ? element : index);
          if (second !== undefined) this.#setVariable(second, element);
        } else {
          this.#variables[mark - 1]!.value = element;
          if (second !== undefined) this.#variables[mark - 2]!.value = index;
        }
      }
      const jump = this.#walk(element, node.list);
      this.#variables.length = mark;
      return jump !== 'break';
    };

    let ran = false;
    if (value instanceof GoInt) {
      if (variables.length > 1)
        this.#fail(`can't use ${this.#print(ref)} to iterate over more than one variable`);
      for (let i = 0n; i < value.value; i++) {
        ran = true;
        if (!iterate(Ref.none, Ref.of(new GoInt(value.type, i)))) break;
      }
    } else if (value instanceof GoSlice) {
      for (let i = 0; i < value.length; i++) {
        ran = true;
        if (!iterate(Ref.of(goInt(i)), Ref.typed(value.elem, value.at(i)))) break;
      }
    } else if (value instanceof GoMap) {
      this.#context.budget.spend(value.size);
      const entries = value.keys().map((key) => [key, value.get(key)!] as const);
      for (const [key, element] of entries) {
        ran = true;
        if (!iterate(Ref.of(key), Ref.typed(value.elem, element))) break;
      }
    } else if (value !== null) {
      this.#fail(`range can't iterate over ${this.#print(ref)}`);
    }
    let jump: Jump;
    if (!ran && node.elseList !== undefined) jump = this.#walk(dot, node.elseList);
    this.#variables.length = outer;
    return jump === 'break' ? undefined : jump;
  }

  #template(dot: Ref, node: TemplateNode): void {
    const definition = this.#program.definitions.get(node.name);
    if (definition === undefined) this.#fail(`template ${quote(node.name)} not defined`);
    if (this.#depth === MAX_TEMPLATE_DEPTH)
      this.#fail(`exceeded maximum template depth (${MAX_TEMPLATE_DEPTH})`);
    const value = this.#pipeline(dot, node.pipe);
    new Execution(
      this.#program,
      node.name,
      definition,
      value,
      this.#context,
      this.#output,
      this.#depth + 1,
    ).run();
  }

  /** The result is never boxed: the engine unwraps `interface {}` after every command. */
  #pipeline(dot: Ref, pipe: PipeNode | undefined): Ref {
    if (pipe === undefined) return Ref.none;
    this.#node = pipe;
    let value: Final = NOTHING;
    for (const command of pipe.commands) value = this.#command(dot, command, value).unboxed();
    const result = value as Ref;
    for (const name of pipe.variables) {
      if (pipe.isAssign) this.#setVariable(name, result);
      else this.#variables.push({ name, value: result });
    }
    return result;
  }

  #rejectArguments(args: readonly Operand[], final: Final): void {
    if (args.length > 1 || final !== NOTHING) {
      this.#fail(`can't give argument to non-function ${this.#show(args[0]!)}`);
    }
  }

  #command(dot: Ref, command: CommandNode, final: Final): Ref {
    this.#context.budget.spend(1);
    const { args } = command;
    const first = args[0]!;
    switch (first.kind) {
      case 'identifier':
        return this.#function(dot, first, command, args, final);
      case 'pipe':
        this.#rejectArguments(args, final);
        return this.#pipeline(dot, first);
      case 'field':
      case 'variable':
      case 'chain':
        return this.#path(dot, first, args, final);
      default:
    }
    this.#node = first;
    this.#rejectArguments(args, final);
    if (first.kind === 'nil') this.#fail('nil is not a command');
    return this.#constant(dot, first);
  }

  #constant(dot: Ref, node: Operand): Ref {
    switch (node.kind) {
      case 'bool':
      case 'string':
        return Ref.of(node.value);
      case 'dot':
        return dot;
      case 'number':
        return this.#number(node);
      default:
        return this.#fail(`can't handle assignment of ${this.#show(node)} to empty interface argument`);
    }
  }

  /** The type of a numeric constant follows from how it is written. */
  #number(node: NumberNode): Ref {
    this.#node = node;
    const { text } = node;
    if (node.complex !== undefined) return Ref.of(node.complex);
    const isHexInt = /^0[xX].*$/s.test(text) && text.length > 2 && !/[pP]/.test(text);
    if (node.float !== undefined && !isHexInt && text[0] !== "'" && /[.eEpP]/.test(text))
      return Ref.of(node.float);
    if (node.int !== undefined) return Ref.of(goInt(node.int));
    return this.#fail(`${text} overflows int`);
  }

  /** `.a.b`, `$x.a.b` and `(...).a.b`. */
  #path(
    dot: Ref,
    node: Extract<Operand, { kind: 'field' | 'variable' | 'chain' }>,
    args: readonly Operand[],
    final: Final,
  ): Ref {
    this.#node = node;
    let receiver = dot;
    let names = node.path;
    if (node.kind === 'variable') {
      const name = node.path[0]!;
      const variable = this.#variables.findLast((v) => v.name === name);
      if (variable === undefined) this.#fail(`undefined variable: ${name}`);
      receiver = variable.value;
      names = node.path.slice(1);
      if (names.length === 0) {
        this.#rejectArguments(args, final);
        return receiver;
      }
    } else if (node.kind === 'chain') {
      if (node.node.kind === 'nil') this.#fail(`indirection through explicit nil in ${this.#show(node)}`);
      receiver = this.#argument(dot, undefined, node.node);
    }
    const last = names.length - 1;
    for (let i = 0; i < last; i++) receiver = this.#field(dot, names[i]!, node, [], NOTHING, receiver);
    return this.#field(dot, names[last]!, node, args, final, receiver);
  }

  #field(dot: Ref, name: string, node: Operand, args: readonly Operand[], final: Final, receiver: Ref): Ref {
    this.#context.budget.spend(1);
    if (!receiver.valid) {
      if (this.#program.missingKey === 'error') this.#fail(`nil data; no entry for key ${quote(name)}`);
      return Ref.none;
    }
    const { value, type } = receiver;
    if (value === null) this.#fail(`nil pointer evaluating ${type}.${name}`);
    const method =
      value instanceof GoObject
        ? value.method(name)
        : value instanceof GoInt
          ? intMethod(value, name)
          : undefined;
    if (method !== undefined) return this.#call(dot, method, false, node, name, args, final);
    const hasArguments = args.length > 1 || final !== NOTHING;
    if (value instanceof GoObject) {
      const field = value.fields().find((f) => f.name === name);
      if (field !== undefined) {
        if (!isExported(name)) this.#fail(`${name} is an unexported field of struct type ${type}`);
        if (hasArguments) this.#fail(`${name} has arguments but cannot be invoked as function`);
        return Ref.typed(field.type, field.value);
      }
    } else if (value instanceof GoMap) {
      if (hasArguments) this.#fail(`${name} is not a method but has arguments`);
      const entry = value.get(name);
      if (entry !== undefined) return Ref.typed(value.elem, entry);
      if (this.#program.missingKey === 'error') this.#fail(`map has no entry for key ${quote(name)}`);
      return this.#program.missingKey === 'zero' ? Ref.typed(value.elem, zeroValue(value.elem)) : Ref.none;
    } else if (value instanceof GoNil && kindOf(value) === 'ptr') {
      this.#fail(`nil pointer evaluating ${type}.${name}`);
    }
    return this.#fail(`can't evaluate field ${name} in type ${type}`);
  }

  #function(dot: Ref, node: IdentifierNode, command: Node, args: readonly Operand[], final: Final): Ref {
    this.#node = node;
    const custom = this.#program.functions.get(node.name);
    const fn = custom ?? BUILTINS.get(node.name);
    if (fn === undefined) this.#fail(`${quote(node.name)} is not a defined function`);
    return this.#call(dot, fn, custom === undefined, command, node.name, args, final);
  }

  /** Calls a function or method. `args[0]` is the function itself; `final` is the value piped into it. */
  #call(
    dot: Ref,
    fn: GoFunction,
    isBuiltin: boolean,
    node: Node,
    name: string,
    args: readonly Operand[],
    final: Final,
  ): Ref {
    const operands = args.slice(1);
    const { parameters, variadic } = fn;
    const count = operands.length + (final === NOTHING ? 0 : 1);
    const fixed = variadic ? parameters.length - 1 : parameters.length;
    if (variadic && count < fixed) {
      this.#fail(`wrong number of args for ${name}: want at least ${fixed} got ${operands.length}`);
    }
    if (!variadic && count !== fixed)
      this.#fail(`wrong number of args for ${name}: want ${fixed} got ${count}`);
    if (fn.uncallable !== undefined) this.#fail(fn.uncallable);
    const typeAt = (i: number): string => parameters[Math.min(i, parameters.length - 1)]!;

    if (isBuiltin && (name === 'and' || name === 'or')) {
      let result = Ref.none;
      for (const operand of operands) {
        result = this.#argument(dot, 'reflect.Value', operand);
        if (isEmpty(result.value) === (name === 'and')) return result;
      }
      return final === NOTHING ? result : final;
    }

    const values = operands.map((operand, i) => this.#argument(dot, typeAt(i), operand));
    if (final !== NOTHING) values.push(this.#fit(final, typeAt(operands.length)));
    for (const { value } of values) {
      if (typeof value === 'string') this.#context.budget.spend(value.length / CHARACTERS_PER_STEP);
    }
    let result: Value | Ref;
    try {
      if (isBuiltin && name === 'call') {
        const callee = operands[0] === undefined ? describeCallee(values[0]!) : this.#show(operands[0]);
        result = callFunction(this.#context, callee, values[0]!, values.slice(1));
      } else {
        const last = parameters.length - 1;
        const passed = values.map((v, i) =>
          parameters[Math.min(i, last)] === 'reflect.Value' ? v : v.value,
        );
        result = fn.call(this.#context, passed);
      }
    } catch (error) {
      if (error instanceof BudgetError || !(error instanceof GoError || error instanceof ExecutionError))
        throw error;
      this.#node = node;
      this.#fail(`error calling ${name}: ${error.message}`);
    }
    return result instanceof Ref ? result : Ref.typed(fn.result, result);
  }

  /** Checks that a value can be passed where `type` is expected: `validateType` in Go. */
  #fit(ref: Ref, type: string | undefined): Ref {
    if (type === undefined || type === 'reflect.Value') return ref;
    if (!ref.valid) {
      if (canBeNil(type)) return Ref.typed(type, zeroValue(type));
      this.#fail(`invalid value; expected ${type}`);
    }
    if (type === ANY || ref.type === type) return ref;
    const { value } = ref;
    if (value === null) this.#fail(`wrong type for value; expected ${type}; got ${ANY}`);
    const actual = typeOf(value);
    if (actual === type) return Ref.of(value);
    if (actual === `*${type}`) {
      if (value instanceof GoNil) this.#fail(`dereference of nil pointer of type ${type}`);
      return Ref.of(value);
    }
    return this.#fail(`wrong type for value; expected ${type}; got ${actual}`);
  }

  /** Evaluates an argument for a parameter of the given type; `undefined` accepts everything. */
  #argument(dot: Ref, type: string | undefined, node: Operand): Ref {
    this.#node = node;
    this.#context.budget.spend(1);
    switch (node.kind) {
      case 'dot':
        return this.#fit(dot, type);
      case 'nil':
        if (type === 'reflect.Value') return Ref.none;
        if (type !== undefined && canBeNil(type)) return Ref.typed(type, zeroValue(type));
        return this.#fail(`cannot assign nil to ${type}`);
      case 'field':
      case 'variable':
      case 'chain':
        return this.#fit(this.#path(dot, node, [node], NOTHING), type);
      case 'pipe':
        return this.#fit(this.#pipeline(dot, node), type);
      case 'identifier':
        return this.#fit(this.#function(dot, node, node, [node], NOTHING), type);
      default:
    }
    if (type === undefined || type === ANY || type === 'reflect.Value') return this.#constant(dot, node);
    const show = (): string => this.#show(node);
    switch (kindOfType(type)) {
      case 'bool':
        return node.kind === 'bool' ? Ref.of(node.value) : this.#fail(`expected bool; found ${show()}`);
      case 'string':
        return node.kind === 'string' ? Ref.of(node.value) : this.#fail(`expected string; found ${show()}`);
      case 'float64':
        if (node.kind === 'number' && node.float !== undefined) return Ref.of(node.float);
        return this.#fail(`expected float; found ${show()}`);
      case 'complex128':
        if (node.kind === 'number' && node.complex !== undefined) return Ref.of(node.complex);
        return this.#fail(`expected complex; found ${show()}`);
      case 'int':
      case 'int32':
      case 'int64':
        if (node.kind === 'number' && node.int !== undefined)
          return Ref.of(new GoInt(type as 'int', node.int));
        return this.#fail(`expected integer; found ${show()}`);
      case 'uint8':
      case 'uint32':
      case 'uint64':
        if (node.kind === 'number' && node.uint !== undefined)
          return Ref.of(new GoInt(type as 'uint8', node.uint));
        return this.#fail(`expected unsigned integer; found ${show()}`);
      default:
        return this.#fail(`can't handle ${show()} for arg of type ${type}`);
    }
  }

  #printValue(node: Node, ref: Ref): void {
    this.#node = node;
    const { value } = ref;
    if (value instanceof GoFunction || (value instanceof GoNil && kindOf(value) === 'func')) {
      this.#fail(`can't print ${this.#show(node)} of type ${typeOf(value)}`);
    }
    this.#write(sprint(this.#context.budget, [printable(value)]));
  }
}

/** `reflect.Value.String()`, the name Go gives a function piped into `call`. */
function describeCallee({ value }: Ref): string {
  if (value === null) return '<invalid Value>';
  return typeof value === 'string' ? value : `<${typeOf(value)} Value>`;
}
