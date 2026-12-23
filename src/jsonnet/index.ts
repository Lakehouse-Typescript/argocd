/**
 * Jsonnet, compatible with google/go-jsonnet v0.22.0, the version Argo CD uses.
 *
 * ```ts
 * const manifests = evaluateJsonnetFileValue('/repo/app/main.jsonnet', {
 *   importRoot: '/repo',
 *   jpath: ['/repo/app', 'vendor'],
 *   tlaStr: { env: 'prod' },
 *   tlaCode: { replicas: '3' },
 * });
 * ```
 *
 * Every failure is a {@link JsonnetError} with the code `JSONNET_FAILED`. Programs run under limits for stack
 * depth, steps, time and memory, so a hostile program ends with an error as well.
 */
import { ArgoError } from '../errors.ts';
import { confinedImporter, type JsonnetImporter } from './importer.ts';
import { JsonBuilder, type JsonValue, JsonWriter } from './manifest.ts';
import {
  Evaluation,
  type EvaluationSettings,
  type NativeFunction,
  type Program,
  type Variables,
} from './vm.ts';

export {
  type ErrorFormat,
  JsonnetError,
  type JsonnetErrorKind,
  type JsonnetStackFrame,
} from './errors.ts';
export { confinedImporter, type ImportedFile, type JsonnetImporter, memoryImporter } from './importer.ts';
export type { JsonValue } from './manifest.ts';
export type { NativeFunction, Variables } from './vm.ts';

/** What a program can see, and how much it may use. */
export interface JsonnetOptions {
  /** External variables with string values, for `std.extVar`. */
  readonly extStr?: Variables;
  /** External variables given as Jsonnet code. They take precedence over {@link extStr}. */
  readonly extCode?: Variables;
  /** Arguments with string values for a program that is a function. Ignored for other programs. */
  readonly tlaStr?: Variables;
  /** Arguments given as Jsonnet code. They take precedence over {@link tlaStr}. */
  readonly tlaCode?: Variables;
  /** Loads imported files. Cannot be combined with {@link importRoot}. Without either, imports fail. */
  readonly importer?: JsonnetImporter;
  /** Directory that imports must not leave, not even through symbolic links. See {@link confinedImporter}. */
  readonly importRoot?: string;
  /** Library directories for {@link importRoot}. The last one is searched first. */
  readonly jpath?: readonly string[];
  /** Functions for `std.native`. */
  readonly nativeFunctions?: readonly NativeFunction[];
  /** Receives the messages of `std.trace`. They are dropped by default. */
  readonly trace?: (message: string) => void;
  /** Number of nested calls. Default 500, as in go-jsonnet. */
  readonly maxStack?: number;
  /** Number of evaluation steps. Default 500 million. */
  readonly maxSteps?: number;
  /** Time for the evaluation in milliseconds. Default 60 seconds. */
  readonly deadlineMs?: number;
  /**
   * Heap memory for data the evaluation has in use. This is approximate: garbage does not count, and garbage that
   * was there before makes the limit higher. By default the only limit is the heap of the process, of which about
   * 70 percent can be in use.
   */
  readonly maxMemoryBytes?: number;
}

/** Controls the text form of the result. */
export interface JsonnetOutputOptions extends JsonnetOptions {
  /** Return the string a program evaluates to instead of JSON, like `jsonnet -S`. Default false. */
  readonly stringOutput?: boolean;
  /** End the output with a line feed. Default true. */
  readonly trailingNewline?: boolean;
}

/**
 * Evaluates a program and returns the result as JSON, formatted exactly like the output of go-jsonnet.
 *
 * @param filename Name of the program in error messages, and the path that relative imports start from.
 * @param snippet The source code.
 */
export function evaluateJsonnet(
  filename: string,
  snippet: string,
  options: JsonnetOutputOptions = {},
): string {
  return toText({ filename, snippet }, options);
}

/** Like {@link evaluateJsonnet} for a program that is loaded with the importer. */
export function evaluateJsonnetFile(path: string, options: JsonnetOutputOptions): string {
  return toText({ path }, options);
}

/**
 * Evaluates a program and returns the result as plain JavaScript data. Faster than parsing the output of
 * {@link evaluateJsonnet}, and numbers keep their full precision.
 */
export function evaluateJsonnetValue(
  filename: string,
  snippet: string,
  options: JsonnetOptions = {},
): JsonValue {
  return toValue({ filename, snippet }, options);
}

/** Like {@link evaluateJsonnetValue} for a program that is loaded with the importer. */
export function evaluateJsonnetFileValue(path: string, options: JsonnetOptions): JsonValue {
  return toValue({ path }, options);
}

/**
 * Evaluates a program that returns an object, and returns every field as a document of its own, like
 * `jsonnet -m`. The keys are the field names.
 */
export function evaluateJsonnetMulti(
  filename: string,
  snippet: string,
  options: JsonnetOutputOptions = {},
): Map<string, string> {
  const { stringOutput = false, trailingNewline = true } = options;
  const evaluation: Evaluation = new Evaluation(settings(options));
  const { value } = evaluation.run({ filename, snippet }, new JsonBuilder());
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const expected = 'an object whose keys are filenames and values hold the JSON for that file.';
    evaluation.fail(`multi mode: top-level object was a ${typeName(value)}, should be ${expected}`);
  }
  const render = (name: string, content: JsonValue): string => {
    if (!stringOutput) return renderJson(content);
    if (typeof content === 'string') return content;
    const type = goTypeName(content);
    evaluation.fail(
      `multi mode: top-level object's key ${name} has a value of type ${type}, should be a string`,
    );
  };
  return evaluation.guard(
    () =>
      new Map(
        Object.entries(value).map(([name, content]) => {
          const text = render(name, content);
          return [name, trailingNewline ? `${text}\n` : text];
        }),
      ),
  );
}

/** Evaluates a program that returns an array, and returns every element as a document, like `jsonnet -y`. */
export function evaluateJsonnetStream(
  filename: string,
  snippet: string,
  options: JsonnetOptions = {},
): string[] {
  const evaluation: Evaluation = new Evaluation(settings(options));
  const { value } = evaluation.run({ filename, snippet }, new JsonBuilder());
  if (!Array.isArray(value)) {
    const expected = 'an array whose elements hold the JSON for each document in the stream.';
    evaluation.fail(`stream mode: top-level object was a ${typeName(value)}, should be ${expected}`);
  }
  return evaluation.guard(() => value.map((document) => `${renderJson(document)}\n`));
}

function toText(program: Program, options: JsonnetOutputOptions): string {
  const { stringOutput = false, trailingNewline = true } = options;
  const evaluation = new Evaluation(settings(options));
  const text = stringOutput
    ? evaluation.runString(program)
    : evaluation.run(program, new JsonWriter(true)).result();
  return trailingNewline ? `${text}\n` : text;
}

function toValue(program: Program, options: JsonnetOptions): JsonValue {
  return new Evaluation(settings(options)).run(program, new JsonBuilder()).value;
}

function settings(options: JsonnetOptions): EvaluationSettings {
  const { importRoot, jpath } = options;
  let { importer } = options;
  if (importRoot !== undefined) {
    if (importer !== undefined) {
      throw new ArgoError('INVALID_ARGUMENT', 'importer and importRoot cannot be used together');
    }
    importer = confinedImporter(importRoot, jpath);
  }
  return {
    extStr: options.extStr ?? {},
    extCode: options.extCode ?? {},
    tlaStr: options.tlaStr ?? {},
    tlaCode: options.tlaCode ?? {},
    importer,
    nativeFunctions: options.nativeFunctions ?? [],
    trace: options.trace ?? (() => {}),
    maxStack: options.maxStack ?? 500,
    maxSteps: options.maxSteps ?? 500_000_000,
    deadlineMs: options.deadlineMs ?? 60_000,
    maxMemoryBytes: options.maxMemoryBytes ?? Number.POSITIVE_INFINITY,
  };
}

/** Formats plain data like the output of a program. */
function renderJson(value: JsonValue): string {
  const writer = new JsonWriter(true);
  writer.write(value);
  return writer.result();
}

function typeName(value: JsonValue): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** What Go's `%T` prints for a JSON value. */
function goTypeName(value: JsonValue): string {
  if (value === null) return '<nil>';
  if (Array.isArray(value)) return '[]interface {}';
  if (typeof value === 'object') return 'map[string]interface {}';
  return typeof value === 'number' ? 'float64' : typeof value === 'boolean' ? 'bool' : 'string';
}
