/** What the built-in functions accept and return. */
import { panicType } from './errors.ts';
import {
  ANY,
  ANYS,
  BOOL,
  DURATION,
  ERROR,
  FLOAT,
  func,
  type GoType,
  INT,
  LOCATION,
  map,
  STRING,
  STRINGS,
  slice,
  TIME,
} from './types.ts';

/** Types of arguments; `undefined` stands for nil. */
type ArgumentTypes = readonly (GoType | undefined)[];

/** A built-in function takes one of several lists of parameters, or has a rule of its own. */
export type BuiltinSignature =
  | { readonly overloads: readonly GoType[] }
  /** Returns the type of the result. Throws a `Failure` when the arguments are wrong. */
  | { readonly validate: (args: ArgumentTypes) => GoType };

const overloads = (...types: GoType[]): BuiltinSignature => ({ overloads: types });

const nameOf = (type: GoType | undefined): string => type?.name ?? '%!s(<nil>)';

const NUMERIC = new Set(['int', 'int64', 'uint8', 'float64']);
const isNumeric = (type: GoType | undefined): boolean => type !== undefined && NUMERIC.has(type.kind);
const isAny = (type: GoType | undefined): boolean => type?.kind === 'interface';
const isSlice = (type: GoType | undefined): boolean => type?.kind === 'slice';
const isMap = (type: GoType | undefined): boolean => type?.kind === 'map';

function expectOne(args: ArgumentTypes): GoType | undefined {
  if (args.length !== 1) panicType(`invalid number of arguments (expected 1, got ${args.length})`);
  return args[0];
}

/** A function of one argument that must pass one of `checks`. `%` in the message stands for its type. */
const unary = (
  message: string,
  result: GoType | ((type: GoType) => GoType),
  ...checks: ((type: GoType | undefined) => boolean)[]
): BuiltinSignature => ({
  validate: (args) => {
    const type = expectOne(args);
    if (type === undefined || !checks.some((check) => check(type))) {
      return panicType(message.replace('%', () => nameOf(type)));
    }
    return typeof result === 'function' ? result(type) : result;
  },
});

const numeric = (name: string, result: GoType | ((type: GoType) => GoType)): BuiltinSignature =>
  unary(`invalid argument for ${name} (type %)`, result, isNumeric, isAny);

const aggregate = (name: string): BuiltinSignature => ({
  validate: (args) => {
    const [first] = args;
    if (args.length === 0) return panicType(`not enough arguments to call ${name}`);
    for (const type of args) {
      if (isAny(type) || isSlice(type)) return ANY;
      if (!isNumeric(type)) return panicType(`invalid argument for ${name} (type ${nameOf(type)})`);
    }
    return first as GoType;
  },
});

const element = (type: GoType): GoType => (type.kind === 'slice' ? (type.elem as GoType) : ANY);

const text = (...params: GoType[]): GoType => func(params, [STRING]);
const bits = overloads(func([INT, INT], [INT]));
const ANY_MAP = map(ANY, ANY);
const PREDICATE = func([ANY], [BOOL]);
const predicated = (result: GoType): BuiltinSignature => overloads(func([ANYS, PREDICATE], [result]));

const sortable = [ANYS, slice(INT), slice(FLOAT), STRINGS];
const [anys, ints, floats, strings] = sortable as [GoType, GoType, GoType, GoType];

const SIGNATURES = new Map<string, BuiltinSignature>([
  ...['all', 'none', 'any', 'one'].map((name) => [name, predicated(BOOL)] as const),
  ...['findIndex', 'findLastIndex', 'count', 'sum'].map((name) => [name, predicated(INT)] as const),
  ...['find', 'findLast'].map((name) => [name, predicated(ANY)] as const),
  ['filter', predicated(ANYS)],
  ['map', overloads(func([ANYS, func([ANY], [ANY])], [ANYS]))],
  ['groupBy', overloads(func([ANYS, func([ANY], [ANY])], [map(ANY, ANYS)]))],
  ['sortBy', overloads(func([ANYS, PREDICATE, STRING], [ANYS]))],
  ['reduce', overloads(func([ANYS, func([ANY, ANY], [ANY]), ANY], [ANY]))],
  [
    'len',
    unary('invalid argument for len (type %)', INT, isSlice, isMap, isAny, (type) => type?.kind === 'string'),
  ],
  ['type', overloads(text(ANY))],
  ['abs', numeric('abs', (type) => type)],
  ['ceil', numeric('ceil', FLOAT)],
  ['floor', numeric('floor', FLOAT)],
  ['round', numeric('round', FLOAT)],
  [
    'int',
    unary('invalid argument for int (type %)', INT, isNumeric, isAny, (type) => type?.kind === 'string'),
  ],
  [
    'float',
    unary('invalid argument for float (type %)', FLOAT, isNumeric, isAny, (type) => type?.kind === 'string'),
  ],
  ['string', overloads(text(ANY))],
  ['trim', overloads(text(STRING), text(STRING, STRING))],
  ['trimPrefix', overloads(text(STRING, STRING), text(STRING))],
  ['trimSuffix', overloads(text(STRING, STRING), text(STRING))],
  ['upper', overloads(text(STRING))],
  ['lower', overloads(text(STRING))],
  ['split', overloads(func([STRING, STRING], [STRINGS]), func([STRING, STRING, INT], [STRINGS]))],
  ['splitAfter', overloads(func([STRING, STRING], [STRINGS]), func([STRING, STRING, INT], [STRINGS]))],
  ['replace', overloads(text(STRING, STRING, STRING, INT), text(STRING, STRING, STRING))],
  ['repeat', overloads(text(STRING, INT))],
  [
    'join',
    overloads(text(STRINGS, STRING), text(ANYS, STRING), text(ANYS), text(STRINGS, STRING), text(STRINGS)),
  ],
  ['indexOf', overloads(func([STRING, STRING], [INT]))],
  ['lastIndexOf', overloads(func([STRING, STRING], [INT]))],
  ['hasPrefix', overloads(func([STRING, STRING], [BOOL]))],
  ['hasSuffix', overloads(func([STRING, STRING], [BOOL]))],
  ['max', aggregate('max')],
  ['min', aggregate('min')],
  ['mean', aggregate('mean')],
  ['median', aggregate('median')],
  ['toJSON', overloads(text(ANY))],
  ['fromJSON', overloads(func([STRING], [ANY]))],
  ['toBase64', overloads(text(STRING))],
  ['fromBase64', overloads(text(STRING))],
  [
    'now',
    {
      validate: (args) => {
        const isZone = args.length === 1 && args[0]?.name === LOCATION.name;
        if (args.length === 0 || isZone) return TIME;
        return panicType(`invalid number of arguments (expected 0, got ${args.length})`);
      },
    },
  ],
  ['duration', overloads(func([STRING], [DURATION, ERROR]))],
  [
    'date',
    {
      validate: (args) => {
        if (args.length < 1) panicType('invalid number of arguments (expected at least 1, got 0)');
        const count = args[0]?.name === LOCATION.name ? args.length - 1 : args.length;
        if (count > 3) panicType(`invalid number of arguments (expected at most 3, got ${count})`);
        return TIME;
      },
    },
  ],
  ['timezone', overloads(func([STRING], [LOCATION, ERROR]))],
  ['first', unary('cannot get first element from %', element, isAny, isSlice)],
  ['last', unary('cannot get last element from %', element, isAny, isSlice)],
  // Checked by the checker itself.
  ['get', overloads()],
  [
    'take',
    {
      validate: (args) => {
        if (args.length !== 2) panicType(`invalid number of arguments (expected 2, got ${args.length})`);
        const [from, count] = args;
        if (!isAny(from) && !isSlice(from)) return panicType(`cannot take from ${nameOf(from)}`);
        if (!isAny(count) && count?.kind !== 'int' && count?.kind !== 'int64') {
          return panicType(`cannot take ${nameOf(count)} elements`);
        }
        return from as GoType;
      },
    },
  ],
  ['keys', unary('cannot get keys from %', ANYS, isAny, isMap)],
  ['values', unary('cannot get values from %', ANYS, isAny, isMap)],
  ['toPairs', unary('cannot transform % to pairs', ANYS, isAny, isMap)],
  ['fromPairs', unary('cannot transform % from pairs', ANY_MAP, isAny, isSlice)],
  ['reverse', unary('cannot reverse %', ANYS, isAny, isSlice)],
  ['uniq', unary('cannot uniq %', ANYS, isAny, isSlice)],
  [
    'concat',
    {
      validate: (args) => {
        if (args.length === 0) panicType('invalid number of arguments (expected at least 1, got 0)');
        for (const type of args) {
          if (!isAny(type) && !isSlice(type)) panicType(`cannot concat ${nameOf(type)}`);
        }
        return ANYS;
      },
    },
  ],
  ['flatten', unary('cannot flatten %', ANYS, isAny, isSlice)],
  [
    'sort',
    overloads(
      ...sortable.map((type) => func([type, STRING], [ANYS])),
      ...[anys, floats, strings, ints].map((type) => func([type], [ANYS])),
    ),
  ],
  ...['bitand', 'bitor', 'bitxor', 'bitnand', 'bitshl', 'bitshr', 'bitushr'].map(
    (name) => [name, bits] as const,
  ),
  ['bitnot', overloads(func([INT], [INT]))],
]);

/** The signature of a built-in function. */
export const signatureOf = (name: string): BuiltinSignature | undefined => SIGNATURES.get(name);

/** Names of all built-in functions. */
export const BUILTIN_NAMES: ReadonlySet<string> = new Set(SIGNATURES.keys());

/** The type of a built-in function that is used as a value: that of its first overload. */
export function builtinType(name: string): GoType | undefined {
  const signature = SIGNATURES.get(name);
  if (signature === undefined) return undefined;
  const first = 'overloads' in signature ? signature.overloads[0] : undefined;
  return first ?? func([ANYS], [ANY, ERROR], true);
}
