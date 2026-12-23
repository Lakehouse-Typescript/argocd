/** Sprig's functions on values of any type: defaults, JSON, types and flow control. */

import type { CallContext } from '../context.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { decodeJson, type EncodeOptions, encodeJson } from '../json.ts';
import { deepEqual, GoError, GoNil, isEmpty, kindOf, typeOf, type Value } from '../values.ts';

/** `mustToJson` and its variants. */
function encoder(options: EncodeOptions) {
  return defineFunction('any -> string', ({ budget }, value) => encodeJson(value, options, budget));
}

/** `toJson` and `toPrettyJson`, which give an empty text for a value that JSON cannot hold. */
function lenientEncoder(options: EncodeOptions) {
  return defineFunction('any -> string', ({ budget }, value) => {
    try {
      return encodeJson(value, options, budget);
    } catch (error) {
      if (error instanceof GoError) return '';
      throw error;
    }
  });
}

function fromJson({ budget }: CallContext, text: string): Value {
  try {
    return decodeJson(text, budget).value;
  } catch (error) {
    if (error instanceof GoError) return null;
    throw error;
  }
}

function mustFromJson({ budget }: CallContext, text: string): Value {
  const { value, rangeError } = decodeJson(text, budget);
  if (rangeError !== undefined) throw new GoError(rangeError);
  return value;
}

/** Go's `%T`; a nil interface has no type. */
function typeName(value: Value): string {
  return value instanceof GoNil ? value.type : typeOf(value);
}

const compactJson: EncodeOptions = { escapeHtml: true };
const prettyJson: EncodeOptions = { escapeHtml: true, pretty: true };
const rawJson: EncodeOptions = { escapeHtml: false };

/** The functions on any value by name. */
export const VALUES: FunctionMap = new Map([
  [
    'default',
    defineFunction('any, ...any -> any', (_, fallback, given) =>
      given.length === 0 || isEmpty(given[0]!) ? fallback : given[0]!,
    ),
  ],
  ['empty', defineFunction('any -> bool', (_, value) => isEmpty(value))],
  [
    'coalesce',
    defineFunction('...any -> any', (_, values) => values.find((value) => !isEmpty(value)) ?? null),
  ],
  ['all', defineFunction('...any -> bool', (_, values) => !values.some(isEmpty))],
  ['any', defineFunction('...any -> bool', (_, values) => values.some((value) => !isEmpty(value)))],
  ['ternary', defineFunction('any, any, bool -> any', (_, yes, no, condition) => (condition ? yes : no))],
  ['fromJson', defineFunction('string -> any', fromJson)],
  ['mustFromJson', defineFunction('string -> any', mustFromJson)],
  ['toJson', lenientEncoder(compactJson)],
  ['mustToJson', encoder(compactJson)],
  ['toPrettyJson', lenientEncoder(prettyJson)],
  ['mustToPrettyJson', encoder(prettyJson)],
  ['toRawJson', encoder(rawJson)],
  ['mustToRawJson', encoder(rawJson)],
  ['typeOf', defineFunction('any -> string', (_, value) => typeName(value))],
  ['typeIs', defineFunction('string, any -> bool', (_, name, value) => name === typeName(value))],
  [
    'typeIsLike',
    defineFunction('string, any -> bool', (_, name, value) => [name, `*${name}`].includes(typeName(value))),
  ],
  ['kindOf', defineFunction('any -> string', (_, value) => kindOf(value))],
  ['kindIs', defineFunction('string, any -> bool', (_, name, value) => name === kindOf(value))],
  [
    'deepEqual',
    defineFunction('any, any -> bool', ({ budget }, a, b) => deepEqual(a, b, (steps) => budget.spend(steps))),
  ],
  [
    'fail',
    defineFunction('string -> string', (_, message) => {
      throw new GoError(message);
    }),
  ],
]);
