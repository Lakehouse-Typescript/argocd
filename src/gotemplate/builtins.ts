/** The predefined functions of `text/template`. `and`, `or` and `call` are completed by the engine. */

import type { Budget, CallContext } from './context.ts';
import { sprint, sprintf, sprintln } from './fmt.ts';
import { defineFunction, type FunctionMap } from './functions.ts';
import { byteLength, byteSlice, compareText, isPrint, toBytes } from './text.ts';
import { queryEscape } from './url.ts';
import {
  canBeNil,
  GoComplex,
  GoError,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  type IntType,
  isEmpty,
  kindOf,
  kindOfType,
  Ref,
  typeOf,
  type Value,
  zeroValue,
} from './values.ts';

const INT_KIND = /^u?int(?:8|32|64)?$/;

/** Fits an argument to a parameter type; integers convert to any integer type. */
function prepareArgument(ref: Ref, type: string): Value | Ref {
  let { value } = ref;
  if (!ref.valid || value === null) {
    if (type === 'reflect.Value') return ref;
    if (!canBeNil(type)) throw new GoError(`value is nil; should be of type ${type}`);
    value = zeroValue(type);
    return value;
  }
  if (type === 'reflect.Value') return ref;
  if (kindOfType(type) === 'interface' || typeOf(value) === type) return value;
  if (value instanceof GoInt && INT_KIND.test(kindOfType(type)))
    return new GoInt(type as IntType, value.value);
  throw new GoError(`value has type ${typeOf(value)}; should be ${type}`);
}

/** The value of an index or slice bound, which may be as large as `capacity`. */
function indexArgument(index: Ref, capacity: number): number {
  const { value } = index;
  if (value === null) throw new GoError('cannot index slice/array with nil');
  if (!(value instanceof GoInt)) throw new GoError(`cannot index slice/array with type ${typeOf(value)}`);
  const at = BigInt.asIntN(64, value.value);
  if (at < 0n || at > BigInt(capacity)) throw new GoError(`index out of range: ${at}`);
  return Number(at);
}

function indexValue(_: CallContext, start: Ref, indexes: readonly Ref[]): Ref {
  let item = start.unboxed();
  if (!item.valid) throw new GoError('index of untyped nil');
  for (const index of indexes) {
    const { value } = item;
    if (value === null || value instanceof GoNil) throw new GoError('index of nil pointer');
    if (value instanceof GoMap) {
      const key = prepareArgument(index.unboxed(), 'string') as string;
      item = Ref.typed(value.elem, value.get(key) ?? zeroValue(value.elem));
    } else if (value instanceof GoSlice) {
      const at = indexArgument(index.unboxed(), value.length);
      if (at === value.length) throw new GoError('reflect: slice index out of range');
      item = Ref.typed(value.elem, value.at(at));
    } else if (typeof value === 'string') {
      const bytes = toBytes(value);
      const at = indexArgument(index.unboxed(), bytes.length);
      if (at === bytes.length) throw new GoError('reflect: string index out of range');
      item = Ref.of(new GoInt('uint8', bytes[at]!));
    } else {
      throw new GoError(`can't index item of type ${typeOf(value)}`);
    }
  }
  return item;
}

function sliceValue(_: CallContext, item: Ref, indexes: readonly Ref[]): Ref {
  const { value } = item;
  if (value === null) throw new GoError('slice of untyped nil');
  if (value instanceof GoNil) throw new GoError('slice of nil pointer');
  if (indexes.length > 3) throw new GoError(`too many slice indexes: ${indexes.length}`);
  let capacity: number;
  let length: number;
  if (typeof value === 'string') {
    if (indexes.length === 3) throw new GoError('cannot 3-index slice a string');
    length = byteLength(value);
    capacity = length;
  } else if (value instanceof GoSlice) {
    ({ length, capacity } = value);
  } else {
    throw new GoError(`can't slice item of type ${typeOf(value)}`);
  }
  const bounds = indexes.map((index) => indexArgument(index.unboxed(), capacity));
  const start = bounds[0] ?? 0;
  const end = bounds[1] ?? length;
  if (start > end) throw new GoError(`invalid slice index: ${start} > ${end}`);
  const limit = bounds[2];
  if (limit !== undefined && end > limit) throw new GoError(`invalid slice index: ${end} > ${limit}`);
  if (typeof value === 'string') return Ref.of(byteSlice(value, start, end));
  return Ref.of(value.slice(start, end, limit));
}

function lengthOf(_: CallContext, item: Ref): number {
  const { value } = item;
  if (item.boxed ? value === null : value instanceof GoNil) throw new GoError('len of nil pointer');
  if (typeof value === 'string') return byteLength(value);
  if (value instanceof GoSlice) return value.length;
  if (value instanceof GoMap) return value.size;
  if (!item.valid) throw new GoError('reflect: call of reflect.Value.Type on zero Value');
  throw new GoError(`len of type ${typeOf(value)}`);
}

/** Calls a function found in the data; the `call` builtin. */
export function callFunction(context: CallContext, name: string, fn: Ref, args: readonly Ref[]): Ref {
  const { value } = fn;
  if (value === null) throw new GoError('call of nil');
  if (!(value instanceof GoFunction)) {
    if (value instanceof GoNil && kindOf(value) === 'func') {
      throw new GoError('reflect.Value.Call: call of nil function');
    }
    throw new GoError(`non-function ${name} of type ${typeOf(value)}`);
  }
  const { parameters, variadic } = value;
  const fixed = variadic ? parameters.length - 1 : parameters.length;
  if (variadic ? args.length < fixed : args.length !== fixed) {
    throw new GoError(
      `wrong number of args for ${name}: got ${args.length} want ${variadic ? 'at least ' : ''}${fixed}`,
    );
  }
  const values = args.map((arg, i) => {
    try {
      return prepareArgument(arg.unboxed(), parameters[Math.min(i, parameters.length - 1)]!);
    } catch (error) {
      if (error instanceof GoError) throw new GoError(`arg ${i}: ${error.message}`);
      throw error;
    }
  });
  const result = value.call(context, values);
  return result instanceof Ref ? result : Ref.typed(value.result, result);
}

type BasicKind = 'bool' | 'int' | 'uint' | 'float' | 'complex' | 'string';

function basicKind(value: Value): BasicKind | undefined {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'float';
  if (value instanceof GoInt) return value.unsigned ? 'uint' : 'int';
  return value instanceof GoComplex ? 'complex' : undefined;
}

function isNil(value: Value): boolean {
  if (value === null || value instanceof GoNil) return true;
  return (value instanceof GoMap || value instanceof GoSlice) && value.isNil;
}

function incompatible(a: Value, b: Value): never {
  throw new GoError(`incompatible types for comparison: ${typeOf(a)} and ${typeOf(b)}`);
}

function equalTo(budget: Budget, a: Value, b: Value): boolean {
  const kind = basicKind(a);
  const other = basicKind(b);
  if (a instanceof GoInt && b instanceof GoInt) return a.value === b.value;
  if (kind !== other) {
    if (a !== null && b !== null) incompatible(a, b);
    return false;
  }
  if (a instanceof GoComplex && b instanceof GoComplex)
    return a.real === b.real && a.imaginary === b.imaginary;
  if (kind !== undefined) return a === b;
  if (a !== null && b !== null && kindOf(a) !== kindOf(b)) {
    throw new GoError(sprintf(budget, 'non-comparable types %s: %v, %s: %v', [a, typeOf(a), typeOf(b), b]));
  }
  if (isNil(a) || isNil(b)) return isNil(a) === isNil(b);
  if (!(b instanceof GoObject)) {
    throw new GoError(sprintf(budget, 'non-comparable type %s: %v', [b, typeOf(b)]));
  }
  return a instanceof GoObject && typeOf(a) === typeOf(b) && a.equals(b);
}

function equal(context: CallContext, first: Ref, others: readonly Ref[]): boolean {
  if (others.length === 0) throw new GoError('missing argument for comparison');
  return others.some((other) => equalTo(context.budget, first.value, other.value));
}

function less(a: Value, b: Value): boolean {
  const kind = basicKind(a);
  const other = basicKind(b);
  if (kind === undefined || other === undefined) throw new GoError('invalid type for comparison');
  if (a instanceof GoInt && b instanceof GoInt) return a.value < b.value;
  if (kind !== other) incompatible(a, b);
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b) < 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b;
  throw new GoError('invalid type for comparison');
}

function lessOrEqual(context: CallContext, a: Ref, b: Ref): boolean {
  return less(a.value, b.value) || equalTo(context.budget, a.value, b.value);
}

/** What `{{ x }}` prints for a value: nothing found prints `<no value>`. */
export function printable(value: Value): Value {
  return value === null ? '<no value>' : value;
}

function escaperText(context: CallContext, args: readonly Value[]): string {
  return sprint(context.budget, args.map(printable));
}

const HTML_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\0', '\uFFFD'],
  ['"', '&#34;'],
  ["'", '&#39;'],
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
]);

/** `template.HTMLEscapeString`. */
export function htmlEscape(text: string): string {
  return text.replace(/[\0"'&<>]/g, (char) => HTML_ESCAPES.get(char)!);
}

const JS_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\\', '\\\\'],
  ["'", "\\'"],
  ['"', '\\"'],
  ['<', '\\u003C'],
  ['>', '\\u003E'],
  ['&', '\\u0026'],
  ['=', '\\u003D'],
]);

/** `template.JSEscapeString`. */
export function jsEscape(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const replacement = JS_ESCAPES.get(char);
    if (replacement !== undefined) out += replacement;
    else if (code < 32) out += `\\u00${code.toString(16).toUpperCase().padStart(2, '0')}`;
    else if (code < 128 || (code >= 0xd800 && code <= 0xdfff) || isPrint(code)) out += char;
    else out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

const completedByTheEngine = (): never => {
  throw new Error('unreachable');
};

/** The predefined functions. */
export const BUILTINS: FunctionMap = new Map([
  ['and', defineFunction('ref, ...ref -> ref', completedByTheEngine)],
  ['or', defineFunction('ref, ...ref -> ref', completedByTheEngine)],
  ['call', defineFunction('ref, ...ref -> ref', completedByTheEngine)],
  ['not', defineFunction('ref -> bool', (_, item) => isEmpty(item.value))],
  ['html', defineFunction('...any -> string', (context, args) => htmlEscape(escaperText(context, args)))],
  ['js', defineFunction('...any -> string', (context, args) => jsEscape(escaperText(context, args)))],
  [
    'urlquery',
    defineFunction('...any -> string', (context, args) => queryEscape(escaperText(context, args))),
  ],
  ['index', defineFunction('ref, ...ref -> ref', indexValue)],
  ['slice', defineFunction('ref, ...ref -> ref', sliceValue)],
  ['len', defineFunction('ref -> int', lengthOf)],
  ['print', defineFunction('...any -> string', ({ budget }, args) => sprint(budget, args))],
  ['println', defineFunction('...any -> string', ({ budget }, args) => sprintln(budget, args))],
  [
    'printf',
    defineFunction('string, ...any -> string', ({ budget }, format, args) => sprintf(budget, format, args)),
  ],
  ['eq', defineFunction('ref, ...ref -> bool', equal)],
  ['ne', defineFunction('ref, ref -> bool', (context, a, b) => !equal(context, a, [b]))],
  ['lt', defineFunction('ref, ref -> bool', (_, a, b) => less(a.value, b.value))],
  ['le', defineFunction('ref, ref -> bool', lessOrEqual)],
  ['gt', defineFunction('ref, ref -> bool', (context, a, b) => !lessOrEqual(context, a, b))],
  ['ge', defineFunction('ref, ref -> bool', (_, a, b) => !less(a.value, b.value))],
]);
