/** Puts a program together with its variables, imports and limits, and runs it. */
import { ArgoError, errorMessage } from '../errors.ts';
import { ElementNode, type ImportNode } from './ast.ts';
import { JsonnetError } from './errors.ts';
import type { JsonnetImporter } from './importer.ts';
import { fromPlain } from './json.ts';
import { type Budget, type Host, Machine, type Task } from './machine.ts';
import { JsonBuilder, type JsonValue, type Sink } from './manifest.ts';
import { parse } from './parser.ts';
import { resolve } from './resolve.ts';
import { SourceFile, Span, type TraceElement } from './source.ts';
import { fileEnvironment } from './std.ts';
import { decodeUtf8, wellFormed } from './text.ts';
import { type Cell, JArray, JFunction, Thunk, typeOf, type Value } from './values.ts';

/** Names and values, as an object or, for names that come from users, preferably as a map. */
export type Variables = Readonly<Record<string, string>> | ReadonlyMap<string, string>;

/** A function that programs get with `std.native(name)`. */
export interface NativeFunction {
  readonly name: string;
  readonly parameters: readonly string[];
  /** Computes the result from plain JSON values. The message of a thrown error becomes a Jsonnet error. */
  call(...args: JsonValue[]): unknown;
}

/** Settings that all ways of evaluating a program have in common. */
export interface EvaluationSettings extends Budget {
  readonly extStr: Variables;
  readonly extCode: Variables;
  readonly tlaStr: Variables;
  readonly tlaCode: Variables;
  readonly importer: JsonnetImporter | undefined;
  readonly nativeFunctions: readonly NativeFunction[];
  readonly trace: (message: string) => void;
}

/** A program given by its text, or by the path under which the importer finds it. */
export type Program = { readonly filename: string; readonly snippet: string } | { readonly path: string };

function phase(name: string): TraceElement {
  return { loc: name, context: undefined };
}

const EVALUATION = phase('During evaluation');
const TOP_LEVEL_CALL = phase('Top-level function call');
const MANIFESTATION = phase('During manifestation');

function entriesOf(variables: Variables): [string, string][] {
  return variables instanceof Map ? [...variables] : Object.entries(variables);
}

interface CachedFile {
  readonly path: string;
  readonly data: string | Uint8Array;
  text: string | undefined;
  /** The value of the file as code. */
  code: Thunk | JsonnetError | undefined;
}

/** A single run of a program. */
export class Evaluation implements Host {
  private readonly settings: EvaluationSettings;
  private readonly machine: Machine;
  private readonly variables = new Map<string, Cell>();
  private readonly variableCode: ReadonlyMap<string, string>;
  private readonly natives: ReadonlyMap<string, JFunction>;
  /** By importing file and requested path. */
  private readonly imports = new Map<string, Map<string, CachedFile>>();
  /** By the path that the importer reports. */
  private readonly files = new Map<string, CachedFile>();

  constructor(settings: EvaluationSettings) {
    this.settings = settings;
    this.machine = new Machine(this, settings);
    this.variableCode = new Map(entriesOf(settings.extCode));
    for (const [name, value] of entriesOf(settings.extStr)) {
      if (!this.variableCode.has(name)) this.variables.set(name, wellFormed(value));
    }
    this.natives = new Map(settings.nativeFunctions.map((native) => [native.name, wrapNative(native)]));
  }

  /** Runs the program and sends its value to a sink. */
  run<S extends Sink>(program: Program, sink: S): S {
    return this.guard(() => {
      const value = this.evaluate(program);
      this.machine.run(this.machine.manifest(value, sink, MANIFESTATION));
      return sink;
    });
  }

  /** Runs a program whose value is a string. */
  runString(program: Program): string {
    return this.guard(() => {
      const value = this.evaluate(program);
      if (typeof value === 'string') return value;
      this.fail(`expected string result, got: ${typeOf(value)}`);
    });
  }

  /** Fails the program after its value has been computed. */
  fail(reason: string): never {
    this.machine.fail(reason, MANIFESTATION);
  }

  /** Makes sure that everything that goes wrong ends as an error of this package. */
  guard<Result>(action: () => Result): Result {
    try {
      return action();
    } catch (error) {
      // The JavaScript engine reports strings, arrays and maps that get too large as range errors, and so does it
      // when its stack is exhausted.
      if (!(error instanceof RangeError)) throw error;
      const reason = `evaluation exceeds a limit of the JavaScript engine: ${error.message}`;
      throw new JsonnetError('budget', reason, { cause: error });
    }
  }

  // The program and the pieces of code it refers to

  private evaluate(program: Program): Value {
    const { machine } = this;
    const { node, env } = this.loadProgram(program);
    const value = machine.run(machine.evaluateNode(node!, env, EVALUATION));
    if (!(value instanceof JFunction)) return value;
    const { tlaStr, tlaCode } = this.settings;
    const named = new Map<string, Cell>();
    for (const [name, text] of entriesOf(tlaStr)) named.set(name, wellFormed(text));
    for (const [name, code] of entriesOf(tlaCode))
      named.set(name, this.compileLater('top-level-arg', name, code));
    const cells = [...named].map(([name, cell]) => ({ name, cell }));
    return machine.run(machine.invoke(value, [], cells, false, TOP_LEVEL_CALL));
  }

  private loadProgram(program: Program): Thunk {
    if ('snippet' in program) return this.compile(program.filename, program.filename, program.snippet);
    let code: Thunk | JsonnetError;
    try {
      code = this.compileFile(this.findFile('', program.path));
    } catch (error) {
      if (error instanceof RangeError || error instanceof JsonnetError) throw error;
      throw new JsonnetError('runtime', errorMessage(error), { cause: error });
    }
    if (code instanceof JsonnetError) throw code;
    return code;
  }

  /** Parses a piece of code. The result is an expression that has not been evaluated. */
  private compile(name: string, importPath: string, text: string): Thunk {
    const charge = (units: number): void => this.machine.charge(units);
    charge(text.length >> 4);
    const node = parse(new SourceFile(name, importPath, wellFormed(text)), charge);
    const layout = resolve(node, charge);
    return new Thunk(node, fileEnvironment(name, layout.size));
  }

  /** Parses the code of a variable, but lets a syntax error only show when the variable is used. */
  private compileLater(kind: string, name: string, code: string): Thunk {
    try {
      return this.compile(`<${kind}:${name}>`, '', code);
    } catch (error) {
      if (!(error instanceof JsonnetError) || error.kind !== 'static') throw error;
      const run = (): never => {
        throw error;
      };
      return new Thunk(new ElementNode(new JFunction(null, null, { ...INDEX_FUNCTION, run }), 0), null);
    }
  }

  /** The code of a file, or the reason why it is not valid. */
  private compileFile(file: CachedFile): Thunk | JsonnetError {
    if (file.code === undefined) {
      try {
        file.code = this.compile(file.path, file.path, textOf(file));
      } catch (error) {
        if (!(error instanceof JsonnetError) || error.kind !== 'static') throw error;
        file.code = error;
      }
    }
    return file.code;
  }

  private findFile(from: string, requested: string): CachedFile {
    let known = this.imports.get(from);
    if (known === undefined) {
      known = new Map();
      this.imports.set(from, known);
    }
    let file = known.get(requested);
    if (file === undefined) {
      const { importer } = this.settings;
      if (importer === undefined) {
        throw new ArgoError('JSONNET_FAILED', `import not available ${requested}: there is no importer`);
      }
      const { path, data } = importer.load(from, requested);
      file = this.files.get(path);
      if (file === undefined) {
        file = { path, data, text: undefined, code: undefined };
        this.files.set(path, file);
      }
      known.set(requested, file);
    }
    return file;
  }

  // Services for the machine

  load(machine: Machine, node: ImportNode): Value | undefined {
    const from = node.loc instanceof Span ? node.loc.file.importPath : '';
    let file: CachedFile;
    try {
      file = this.findFile(from, node.path);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      machine.fail(errorMessage(error));
    }
    if (node.kind === 'importstr') return textOf(file);
    if (node.kind === 'importbin') {
      const bytes = typeof file.data === 'string' ? Buffer.from(file.data, 'utf8') : file.data;
      machine.chargeCells(bytes.length);
      return new JArray(Array.from(bytes));
    }
    const code = this.compileFile(file);
    return code instanceof JsonnetError ? machine.fail(code.summary) : machine.force(code);
  }

  externalVariable(name: string): Cell | undefined {
    let cell = this.variables.get(name);
    if (cell === undefined) {
      const code = this.variableCode.get(name);
      if (code === undefined) return undefined;
      cell = this.compileLater('extvar', name, code);
      this.variables.set(name, cell);
    }
    return cell;
  }

  nativeFunction(name: string): JFunction | undefined {
    return this.natives.get(name);
  }

  trace(message: string): void {
    this.settings.trace(message);
  }
}

const INDEX_FUNCTION = { parameters: [{ name: 'index', optional: false }], defaults: [] };

function textOf(file: CachedFile): string {
  file.text ??= typeof file.data === 'string' ? wellFormed(file.data) : decodeUtf8(file.data);
  return file.text;
}

function wrapNative(native: NativeFunction): JFunction {
  function* run(machine: Machine, args: readonly Value[]): Task {
    const data: JsonValue[] = [];
    for (const argument of args) {
      const builder = new JsonBuilder();
      yield machine.manifest(argument, builder);
      data.push(builder.value);
    }
    let result: unknown;
    try {
      result = native.call(...data);
    } catch (error) {
      machine.fail(errorMessage(error));
    }
    return fromPlain(machine, result);
  }
  return new JFunction(null, null, {
    parameters: native.parameters.map((parameter) => ({ name: parameter, optional: false })),
    defaults: [],
    run: (machine, args) => machine.start(run(machine, args)),
  });
}
