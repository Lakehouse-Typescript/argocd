/** Parsed templates and their execution. */

import { ArgoError } from '../errors.ts';
import { BUILTINS } from './builtins.ts';
import { Budget, type CallContext, DEFAULT_LIMITS, type Limits } from './context.ts';
import { type Definition, ExecutionError, execute, type MissingKey } from './exec.ts';
import type { FunctionMap } from './functions.ts';
import { isEmptyTree, type Source } from './nodes.ts';
import { parse } from './parser.ts';
import { SPRIG } from './sprig/index.ts';
import { quote } from './strconv.ts';
import { fromCaller, toCaller } from './text.ts';
import { isTimeZone, processNanoseconds } from './time.ts';
import { GoError, toGoValue, type Value } from './values.ts';

/** How a template is parsed and run. */
export interface TemplateOptions {
  /** The functions in addition to Go's builtins. Default: {@link sprigFunctions}. */
  readonly functions?: FunctionMap;
  /** Options as `text/template` takes them, for example `['missingkey=error']`. */
  readonly options?: readonly string[];
  /** What opens an action. Default: `{{`. */
  readonly leftDelimiter?: string;
  /** What closes an action. Default: `}}`. */
  readonly rightDelimiter?: string;
  /** Work units one execution may use, about a million per second. Default: 1,000,000. */
  readonly maxSteps?: number;
  /** The longest text an execution may produce, in characters. Default: 8 MiB. */
  readonly maxOutputLength?: number;
  /** The IANA name of the zone that date functions call local. Default: `UTC`, as in Argo CD's containers. */
  readonly timeZone?: string;
  /** Replaces the clock. */
  readonly now?: () => Date;
}

function limitsOf(options: TemplateOptions): Limits {
  const { maxSteps = DEFAULT_LIMITS.maxSteps, maxOutputLength = DEFAULT_LIMITS.maxOutputLength } = options;
  if (!(maxSteps >= 0) || !(maxOutputLength >= 0)) {
    throw new ArgoError('INVALID_ARGUMENT', 'the limits of a template must not be negative');
  }
  return { maxSteps, maxOutputLength };
}

const MISSING_KEY: ReadonlyMap<string, MissingKey> = new Map([
  ['missingkey=default', 'invalid'],
  ['missingkey=invalid', 'invalid'],
  ['missingkey=zero', 'zero'],
  ['missingkey=error', 'error'],
]);

/** The effect of `Template.Option`; the last option wins. */
function missingKeyOf(options: readonly string[]): MissingKey {
  let result: MissingKey = 'invalid';
  for (const option of options) {
    const value = MISSING_KEY.get(option);
    if (option === '') throw new ArgoError('TEMPLATE_FAILED', 'empty option string');
    if (value === undefined) throw new ArgoError('TEMPLATE_FAILED', `unrecognized option: ${option}`);
    result = value;
  }
  return result;
}

/**
 * Runs `action`, which recurses as deeply as the template nests, and reports an exhausted stack or an oversized
 * string as an error of the template.
 */
function guarded<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof RangeError) {
      throw new ArgoError('TEMPLATE_FAILED', `template is nested too deeply or too large: ${error.message}`, {
        cause: error,
      });
    }
    if (error instanceof ArgoError)
      throw new ArgoError(error.code, toCaller(error.message), { cause: error });
    throw error;
  }
}

/** The definitions of a text; the text itself is the one called `source.name`. */
function definitionsOf(source: Source, functions: FunctionMap): Map<string, Definition> {
  const trees = parse(source, (name) => functions.has(name) || BUILTINS.has(name));
  return new Map([...trees].map(([name, root]) => [name, { source, root }]));
}

/**
 * A parsed template. It is immutable and can be executed any number of times.
 *
 * Create one with {@link parseTemplate}.
 */
export class Template {
  /** The name that appears in error messages. */
  readonly name: string;
  readonly #source: Source;
  readonly #functions: FunctionMap;
  readonly #missingKey: MissingKey;
  readonly #limits: Limits;
  readonly #timeZone: string;
  readonly #now: (() => Date) | undefined;
  readonly #definitions: ReadonlyMap<string, Definition>;

  /** Parses `text`. Throws an {@link ArgoError} with code `TEMPLATE_FAILED` and Go's message. */
  constructor(name: string, text: string, options: TemplateOptions = {}) {
    const { leftDelimiter, rightDelimiter, functions = SPRIG, timeZone = 'UTC' } = options;
    if (!isTimeZone(timeZone)) {
      throw new ArgoError('INVALID_ARGUMENT', `unknown time zone ${JSON.stringify(timeZone)}`);
    }
    this.name = name;
    this.#functions = functions;
    this.#missingKey = missingKeyOf(options.options ?? []);
    this.#limits = limitsOf(options);
    this.#timeZone = timeZone;
    this.#now = options.now;
    this.#source = {
      name: fromCaller(name),
      text: fromCaller(text),
      leftDelimiter: fromCaller(leftDelimiter || '{{'),
      rightDelimiter: fromCaller(rightDelimiter || '}}'),
    };
    this.#definitions = guarded(() => definitionsOf(this.#source, functions));
  }

  /** The names of the templates the text defines, itself included. */
  get definitions(): string[] {
    return [...this.#definitions.keys()].map(toCaller);
  }

  /**
   * Runs the template on `data` and returns its output.
   *
   * `data` is plain JSON, in which numbers are float64 as they are after `json.Unmarshal`, or contains Go values
   * such as {@link goInt}. It is not changed. Throws an {@link ArgoError} with code `TEMPLATE_FAILED` and Go's
   * message when the template fails or exceeds its limits.
   */
  execute(data: unknown): string {
    return toCaller(guarded(() => this.#run(toGoValue(typeof data === 'string' ? fromCaller(data) : data))));
  }

  #run(data: Value): string {
    const now = this.#now;
    const context: CallContext = {
      budget: new Budget(this.#limits),
      now: () => BigInt(now === undefined ? Date.now() : now().getTime()) * 1_000_000n,
      monotonic: now === undefined ? processNanoseconds : () => 0n,
      timeZone: this.#timeZone,
      render: (text, value) => this.#renderNested(context, text, value),
      tplDepth: 0,
    };
    return this.#execute(this.#definitions.get(this.#source.name)!, this.#definitions, data, context);
  }

  #execute(
    main: Definition,
    definitions: ReadonlyMap<string, Definition>,
    data: Value,
    context: CallContext,
  ): string {
    const program = { definitions, functions: this.#functions, missingKey: this.#missingKey };
    return execute(program, this.#source.name, main, data, context);
  }

  /** Renders a text that can use the definitions of this template, but does not add to them. */
  #renderNested(context: CallContext, text: string, data: Value): string {
    context.budget.text(text.length);
    let added: Map<string, Definition>;
    try {
      added = definitionsOf({ ...this.#source, text }, this.#functions);
    } catch (error) {
      if (!(error instanceof ArgoError)) throw error;
      throw new GoError(`cannot parse template ${quote(text)}: ${error.message}`);
    }
    const main = added.get(this.#source.name)!;
    const definitions = new Map(this.#definitions);
    for (const [name, definition] of added) {
      // An empty definition does not replace an existing one.
      if (!definitions.has(name) || !isEmptyTree(definition.root)) definitions.set(name, definition);
    }
    try {
      return this.#execute(main, definitions, data, context);
    } catch (error) {
      if (!(error instanceof ExecutionError)) throw error;
      throw new GoError(`error during tpl function execution for ${quote(text)}: ${error.message}`);
    }
  }
}

/** Parses a template. Throws an {@link ArgoError} with code `TEMPLATE_FAILED` and Go's message. */
export function parseTemplate(name: string, text: string, options: TemplateOptions = {}): Template {
  return new Template(name, text, options);
}

/** Options of {@link renderTemplate}. */
export interface RenderOptions extends TemplateOptions {
  /** The name of the template in error messages. Default: `template`. */
  readonly name?: string;
}

/** Parses a template and runs it once. */
export function renderTemplate(text: string, data: unknown, options: RenderOptions = {}): string {
  return new Template(options.name ?? 'template', text, options).execute(data);
}

/**
 * The function library Sprig v3.3.0 as Go's text templates use it, without `env`, `expandenv` and
 * `getHostByName`.
 */
export function sprigFunctions(): FunctionMap {
  return new Map(SPRIG);
}
