/** The functions of gojq that are not written in jq. */
import type { Budget } from './budget.ts';
import { type CivilTime, civilFromEpoch, epochFromCivil, LOCAL, type Location, UTC } from './civil-time.ts';
import { Fault, faults } from './fault.ts';
import { decodeUtf8, quote, trimEnd, trimStart } from './go-strings.ts';
import { parseJson } from './json.ts';
import { Lexer, replaceLoneSurrogates } from './lexer.ts';
import * as math from './math.ts';
import {
  ARRAY_ITEM_BYTES,
  add,
  addAll,
  contains,
  divide,
  modulo,
  multiply,
  negate,
  OBJECT_ENTRY_BYTES,
  RangeCursor,
  splitString,
  subtract,
  valuesOf,
} from './operators.ts';
import {
  countCodePoints,
  deletePaths,
  getPath,
  indexValue,
  indices,
  matchesAt,
  setPath,
  slice,
} from './paths.ts';
import { matchRegexp } from './regexp.ts';
import * as special from './special-functions.ts';
import { formatTime, parseTime } from './timefmt.ts';
import {
  compare,
  encodeJson,
  isNumber,
  isObject,
  type JqNumber,
  type JqObject,
  parseNumber,
  setKey,
  sortedKeys,
  toFloat,
  toInt,
  typeOf,
} from './values.ts';

/**
 * A function written in TypeScript. It returns a `Fault` to raise an error, and never changes its arguments.
 * Arguments that the call does not have are `undefined`.
 */
export interface NativeFunction {
  argCounts: readonly number[];
  /** The result is a cursor whose values are the outputs. */
  iterates?: boolean;
  /** The function accepts a `SpelledNumber` and prints it as it is, or passes it on. */
  keepsSpelling?: boolean;
  run(budget: Budget, v: unknown, a: unknown, b: unknown, c: unknown): unknown;
}

const NO_ARGUMENTS = [0] as const;
const ONE_ARGUMENT = [1] as const;
const ZERO_OR_ONE_ARGUMENT = [0, 1] as const;
const TWO_ARGUMENTS = [2] as const;
const THREE_ARGUMENTS = [3] as const;

type Unary = (budget: Budget, v: unknown) => unknown;
type Binary = (budget: Budget, v: unknown, a: unknown) => unknown;
type Ternary = (budget: Budget, v: unknown, a: unknown, b: unknown) => unknown;

const unary = (run: Unary): NativeFunction => ({ argCounts: NO_ARGUMENTS, run });
const binary = (run: Binary): NativeFunction => ({ argCounts: ONE_ARGUMENT, run });
const ternary = (run: Ternary): NativeFunction => ({ argCounts: TWO_ARGUMENTS, run });

const keepingSpelling = (fn: NativeFunction): NativeFunction => ({ ...fn, keepsSpelling: true });

/** The compiler generates code for these itself; the table only declares that they exist. */
const compiled = (argCount: number): NativeFunction => ({ argCounts: [argCount], run: (_budget, v) => v });

/** An operator: works on its two arguments and ignores the input. */
const operator = (apply: (budget: Budget, l: unknown, r: unknown) => unknown): NativeFunction =>
  ternary((budget, _v, l, r) => apply(budget, l, r));

const comparison = (accept: (order: number) => boolean): NativeFunction =>
  operator((budget, l, r) => accept(compare(l, r, budget)));

/** A function on strings only. */
const onString = (name: string, apply: (text: string, budget: Budget) => unknown): NativeFunction =>
  unary((budget, v) => {
    if (typeof v !== 'string') return faults.type0(name, v);
    budget.allocate(v.length);
    return apply(v, budget);
  });

/** A function on a string and a string argument. */
const onStrings = (name: string, apply: (text: string, argument: string) => unknown): NativeFunction =>
  binary((_budget, v, a) =>
    typeof v === 'string' && typeof a === 'string' ? apply(v, a) : faults.type1(name, v, a),
  );

const math1 = (name: string, apply: (x: number) => number): NativeFunction =>
  unary((_budget, v) => {
    const x = toFloat(v);
    return x === undefined ? faults.type0(name, v) : apply(x);
  });

const math2 = (name: string, apply: (x: number, y: number) => number): NativeFunction =>
  ternary((budget, _v, a, b) => {
    const x = toFloat(a);
    const y = toFloat(b);
    if (x === undefined) return faults.type0(name, a);
    // Bessel functions take time proportional to their order.
    if (name === 'jn' || name === 'yn') budget.step(Math.min(Math.abs(x) || 0, special.MAX_ORDER));
    return y === undefined ? faults.type0(name, b) : apply(x, y);
  });

const math3 = (name: string, apply: (x: number, y: number, z: number) => number): NativeFunction => ({
  argCounts: THREE_ARGUMENTS,
  run: (_budget, _v, a, b, c) => {
    const [x, y, z] = [toFloat(a), toFloat(b), toFloat(c)];
    if (x === undefined) return faults.type0(name, a);
    if (y === undefined) return faults.type0(name, b);
    return z === undefined ? faults.type0(name, c) : apply(x, y, z);
  },
});

const toText = (budget: Budget, v: unknown): string => (typeof v === 'string' ? v : encodeJson(v, budget));

const magnitude = (v: JqNumber): JqNumber => (typeof v === 'bigint' ? (v < 0n ? -v : v) : Math.abs(v));

function length(budget: Budget, v: unknown): unknown {
  if (v === null) return 0;
  if (isNumber(v)) return magnitude(v);
  if (typeof v === 'string') {
    budget.step(v.length >>> 4);
    return countCodePoints(v);
  }
  if (Array.isArray(v)) return v.length;
  return isObject(v) ? Object.keys(v).length : faults.type0('length', v);
}

function keys(budget: Budget, v: unknown): unknown {
  if (Array.isArray(v)) {
    budget.allocate(v.length * ARRAY_ITEM_BYTES);
    return Array.from(v.keys());
  }
  if (!isObject(v)) return faults.type0('keys', v);
  const names = sortedKeys(v);
  budget.allocate(names.length * ARRAY_ITEM_BYTES);
  return names;
}

function has(v: unknown, key: unknown): unknown {
  if (v === null) return false;
  if (Array.isArray(v) && isNumber(key)) {
    const index = toInt(key) as number;
    return index >= 0 && index < v.length;
  }
  if (isObject(v) && typeof key === 'string') return Object.hasOwn(v, key);
  return faults.type1('has', v, key);
}

/** `index`, `rindex` and `indices`: positions of an element, a run of elements, or a substring. */
function positions(name: 'index' | 'rindex' | 'indices'): NativeFunction {
  return binary((budget, v, wanted) => {
    if (v === null) return null;
    if (Array.isArray(v)) return inArray(budget, name, v, Array.isArray(wanted) ? wanted : [wanted]);
    if (typeof v === 'string' && typeof wanted === 'string') return inString(budget, name, v, wanted);
    return faults.type1(name, v, wanted);
  });
}

function inArray(budget: Budget, name: string, values: unknown[], wanted: unknown[]): unknown {
  if (name === 'indices') return indices(budget, values, wanted);
  if (wanted.length === 0) return null;
  const last = values.length - wanted.length;
  if (name === 'index') {
    for (let i = 0; i <= last; i++) if (matchesAt(budget, values, wanted, i)) return i;
  } else {
    for (let i = last; i >= 0; i--) if (matchesAt(budget, values, wanted, i)) return i;
  }
  return null;
}

function inString(budget: Budget, name: string, text: string, wanted: string): unknown {
  budget.step(text.length >>> 4);
  if (wanted === '') return name === 'indices' ? [] : null;
  if (name !== 'indices') {
    const unit = name === 'index' ? text.indexOf(wanted) : text.lastIndexOf(wanted);
    return unit < 0 ? null : countCodePoints(text.slice(0, unit));
  }
  const found: number[] = [];
  let counted = 0;
  let position = 0;
  for (let unit = text.indexOf(wanted); unit >= 0; unit = text.indexOf(wanted, unit + 1)) {
    budget.step(1 + (wanted.length >>> 4));
    position += countCodePoints(text.slice(counted, unit));
    counted = unit;
    found.push(position);
  }
  return found;
}

const MAX_CODE_POINT = 0x10ffff;

function implode(budget: Budget, v: unknown): unknown {
  if (!Array.isArray(v)) return faults.type0('implode', v);
  budget.allocate(v.length * 2);
  let text = '';
  for (const item of v) {
    const code = toInt(item);
    if (code === undefined) return faults.type0('implode', v);
    const isValid = code >= 0 && code <= MAX_CODE_POINT && !(code >= 0xd800 && code <= 0xdfff);
    text += isValid ? String.fromCodePoint(code) : '\ufffd';
  }
  return text;
}

function* joined(budget: Budget, values: unknown[], separator: unknown): Generator<unknown> {
  let isFirst = true;
  for (const value of values) {
    yield isFirst ? '' : separator;
    isFirst = false;
    yield typeOf(value) === 'number' || typeof value === 'boolean' ? encodeJson(value, budget) : value;
  }
}

function join(budget: Budget, v: unknown, separator: unknown): unknown {
  const values = valuesOf(budget, v);
  if (values === undefined) return faults.type1('join', v, separator);
  return values.length === 0 ? '' : addAll(budget, joined(budget, values, separator));
}

function toNumber(v: unknown): unknown {
  if (typeOf(v) === 'number') return v;
  if (typeof v !== 'string') return faults.type0('tonumber', v);
  return new Lexer(v).isNumber() ? parseNumber(v) : faults.wrap0('tonumber', v, 'invalid number');
}

function toBoolean(v: unknown): unknown {
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'string') return faults.type0('toboolean', v);
  return v === 'true' || (v === 'false' ? false : faults.wrap0('toboolean', v, 'invalid boolean'));
}

function fromJson(budget: Budget, v: unknown): unknown {
  if (typeof v !== 'string') return faults.type0('fromjson', v);
  const result = parseJson(v, budget);
  if ('value' in result) return result.value;
  return result.hasTrailingData ? faults.type0('fromjson', v) : faults.wrap0('fromjson', v, result.message);
}

// Formats.

const FORMATS: ReadonlyMap<string, string> = new Map([
  ['@text', 'tostring'],
  ['@json', 'tojson'],
  ['@html', '_tohtml'],
  ['@uri', '_touri'],
  ['@urid', '_tourid'],
  ['@csv', '_tocsv'],
  ['@tsv', '_totsv'],
  ['@sh', '_tosh'],
  ['@base64', '_tobase64'],
  ['@base64d', '_tobase64d'],
]);

/** The native function behind a format such as `@base64`. */
export const formatFunction = (format: string): string | undefined => FORMATS.get(format);

/** Replaces single characters. */
const escaper = (pattern: RegExp, replacements: Record<string, string>) => {
  const table = new Map(Object.entries(replacements));
  return (text: string): string => text.replace(pattern, (char) => table.get(char) ?? char);
};

const escapeHtml = escaper(/[<>&'"]/g, {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  "'": '&apos;',
  '"': '&quot;',
});
const escapeCsv = escaper(/["\0]/g, { '"': '""', '\0': '\\0' });
const escapeTsv = escaper(/[\t\r\n\\\0]/g, {
  '\t': '\\t',
  '\r': '\\r',
  '\n': '\\n',
  '\\': '\\\\',
  '\0': '\\0',
});
const escapeShell = escaper(/['\0]/g, { "'": "'\\''", '\0': '\\0' });

/** A format that converts its input to a string first. */
const textFormat = (apply: (text: string, input: unknown) => unknown): NativeFunction =>
  keepingSpelling(
    unary((budget, v) => {
      const text = toText(budget, v);
      budget.allocate(text.length * 2);
      return apply(text, v);
    }),
  );

/** A format for the fields of one row. */
function rowFormat(
  type: 'csv' | 'tsv' | 'sh',
  separator: string,
  escapeField: (text: string) => string,
): NativeFunction {
  return unary((budget, v) => {
    const row = Array.isArray(v) ? v : type === 'sh' ? [v] : undefined;
    if (row === undefined) return faults.type0(`@${type}`, v);
    const fields: string[] = [];
    for (const field of row) {
      if (Array.isArray(field) || isObject(field)) return faults.formatRow(type, field);
      const text = typeof field === 'string' ? escapeField(field) : encodeJson(field);
      budget.allocate(text.length + 2);
      fields.push(typeof field !== 'string' && text === 'null' && type !== 'sh' ? '' : text);
    }
    return fields.join(separator);
  });
}

const percentEncode = (text: string): string =>
  encodeURIComponent(replaceLoneSurrogates(text)).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

function percentDecode(text: string, input: unknown): unknown {
  if (!text.includes('%')) return text;
  const bytes = Buffer.from(text);
  const decoded = Buffer.alloc(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    let byte = bytes[i] as number;
    if (byte === 0x25) {
      const digits = bytes.toString('latin1', i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(digits)) {
        const sequence = quote(decodeUtf8(bytes.subarray(i, i + 3)));
        return faults.wrap0('@urid', input, `invalid URL escape ${sequence}`);
      }
      byte = Number.parseInt(digits, 16);
      i += 2;
    }
    decoded[length++] = byte;
  }
  return decodeUtf8(decoded.subarray(0, length));
}

function decodeBase64(text: string, input: unknown): unknown {
  const end = text.indexOf('=');
  const digits = end < 0 ? text : text.slice(0, end);
  const invalid = digits.search(/[^A-Za-z0-9+/\r\n]/);
  const count = digits.replace(/[\r\n]/g, '').length;
  if (invalid >= 0 || count % 4 === 1) {
    const position = invalid >= 0 ? invalid : digits.length - 1;
    return faults.wrap0('@base64d', input, `illegal base64 data at input byte ${position}`);
  }
  return decodeUtf8(Buffer.from(digits, 'base64'));
}

function format(budget: Budget, v: unknown, name: unknown): unknown {
  if (typeof name !== 'string') return faults.type0('format', name);
  const fn = NATIVE_FUNCTIONS.get(formatFunction(`@${name}`) ?? '');
  return fn === undefined ? faults.formatNotFound(`@${name}`) : fn.run(budget, v, null, null, null);
}

// Arrays.

function flatten(budget: Budget, v: unknown, wanted: unknown): unknown {
  const values = valuesOf(budget, v);
  if (values === undefined) return faults.type0('flatten', v);
  const depth = wanted === undefined ? Number.POSITIVE_INFINITY : toFloat(wanted);
  if (depth === undefined) return faults.type0('flatten', wanted);
  if (depth < 0 || Number.isNaN(depth)) return faults.negativeDepth(depth);
  return flattenInto(budget, [], values, depth);
}

function flattenInto(budget: Budget, target: unknown[], values: unknown[], depth: number): unknown[] {
  budget.allocate(values.length * ARRAY_ITEM_BYTES);
  for (const value of values) {
    budget.step(1);
    if (Array.isArray(value) && depth !== 0) flattenInto(budget, target, value, depth - 1);
    else target.push(value);
  }
  return target;
}

/** `v` and the keys to order it by. `x` is `v` itself for the functions without `_by`. */
function keyed(name: string, v: unknown, x: unknown): { value: unknown; key: unknown }[] | Fault {
  const hasKeys = name.endsWith('_by');
  if (!Array.isArray(v)) return hasKeys ? faults.type1(name, v, x) : faults.type0(name, v);
  if (!Array.isArray(x)) return faults.type1(name, v, x);
  if (v.length !== x.length) return faults.wrap1(name, v, x, 'length mismatch');
  return v.map((value, i) => ({ value, key: x[i] }));
}

/** The items in order of their keys. */
function sorted(
  budget: Budget,
  name: string,
  v: unknown,
  x: unknown,
): { value: unknown; key: unknown }[] | Fault {
  const items = keyed(name, v, x);
  if (items instanceof Fault) return items;
  budget.allocate(items.length * 6 * ARRAY_ITEM_BYTES);
  return items.sort((a, b) => compare(a.key, b.key, budget));
}

function sortBy(name: string): Binary {
  return (budget, v, x) => {
    const items = sorted(budget, name, v, x);
    return items instanceof Fault ? items : items.map(({ value }) => value);
  };
}

function groupBy(budget: Budget, v: unknown, x: unknown): unknown {
  const items = sorted(budget, 'group_by', v, x);
  if (items instanceof Fault) return items;
  const groups: unknown[][] = [];
  let last: unknown;
  for (const { value, key } of items) {
    const group = groups[groups.length - 1];
    if (group !== undefined && compare(last, key, budget) === 0) {
      group.push(value);
    } else {
      groups.push([value]);
      last = key;
    }
  }
  return groups;
}

function uniqueBy(name: string): Binary {
  return (budget, v, x) => {
    const items = sorted(budget, name, v, x);
    if (items instanceof Fault) return items;
    const result: unknown[] = [];
    let last: unknown;
    for (const { value, key } of items) {
      if (result.length > 0 && compare(last, key, budget) === 0) continue;
      result.push(value);
      last = key;
    }
    return result;
  };
}

/** The first smallest or the last largest item. */
function extremeBy(name: string, isMinimum: boolean): Binary {
  return (budget, v, x) => {
    const items = keyed(name, v, x);
    if (items instanceof Fault) return items;
    budget.allocate(items.length * 6 * ARRAY_ITEM_BYTES);
    let best = items[0];
    if (best === undefined) return null;
    for (const item of items.slice(1)) {
      if (compare(best.key, item.key, budget) > 0 === isMinimum) best = item;
    }
    return best.value;
  };
}

const bySelf = (run: Binary): NativeFunction => unary((budget, v) => run(budget, v, v));

function transpose(budget: Budget, v: unknown): unknown {
  if (!Array.isArray(v)) return faults.type0('transpose', v);
  let width = 0;
  for (const row of v) {
    if (!Array.isArray(row)) return faults.type0('transpose', v);
    width = Math.max(width, row.length);
  }
  budget.allocate(width * v.length * ARRAY_ITEM_BYTES);
  return Array.from({ length: width }, (_, i) => v.map((row: unknown[]) => row[i] ?? null));
}

function binarySearch(budget: Budget, v: unknown, wanted: unknown): unknown {
  if (!Array.isArray(v)) return faults.type1('bsearch', v, wanted);
  let low = 0;
  let high = v.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compare(v[middle], wanted, budget) >= 0) high = middle;
    else low = middle + 1;
  }
  return low < v.length && compare(v[low], wanted, budget) === 0 ? low : -low - 1;
}

function captures(budget: Budget, v: unknown): unknown {
  if (!Array.isArray(v)) return faults.expectedArray(v);
  budget.allocate(v.length * OBJECT_ENTRY_BYTES);
  const result: JqObject = {};
  for (const capture of v) {
    if (isObject(capture) && typeof capture['name'] === 'string') {
      setKey(result, capture['name'], capture['string'] ?? null);
    }
  }
  return result;
}

// Dates.

/** The array form of a time: year, month from 0, day, hour, minute, seconds, weekday, day of the year from 0. */
function brokenDownTime(seconds: number, location: Location): number[] {
  // Go truncates the whole seconds but takes the fraction from the floor.
  const whole = toInt(seconds) as number;
  const fraction = seconds - Math.floor(seconds);
  const nanosecond = Number.isFinite(fraction) ? Math.trunc(fraction * 1e9) : 0;
  const time = civilFromEpoch(whole, nanosecond, location);
  return [
    time.year,
    time.month - 1,
    time.day,
    time.hour,
    time.minute,
    time.second + time.nanosecond / 1e9,
    time.weekday,
    time.yearDay - 1,
  ];
}

const breakDown = (name: string, location: Location): NativeFunction =>
  unary((_budget, v) => {
    const seconds = toFloat(v);
    return seconds === undefined ? faults.type0(name, v) : brokenDownTime(seconds, location);
  });

/** Reads the array form of a time; missing fields are 0. */
function timeFromArray(fields: unknown[], location: Location): CivilTime | string {
  const numbers: number[] = [];
  for (const field of fields.slice(0, 8)) {
    const number = toFloat(field);
    if (number === undefined) return 'expected an array of 8 numbers';
    numbers.push(number);
  }
  const whole = (i: number): number => toInt(numbers[i] ?? 0) as number;
  const seconds = numbers[5] ?? 0;
  const epoch = epochFromCivil([whole(0), whole(1) + 1, whole(2), whole(3), whole(4), whole(5)], location);
  const fraction = seconds - Math.floor(seconds);
  return civilFromEpoch(epoch, Number.isFinite(fraction) ? Math.trunc(fraction * 1e9) : 0, location);
}

const toEpoch = (time: CivilTime): number => time.epochSeconds + time.nanosecond / 1e9;

function makeTime(_budget: Budget, v: unknown): unknown {
  if (!Array.isArray(v)) return faults.type0('mktime', v);
  const time = timeFromArray(v, UTC);
  return typeof time === 'string' ? faults.wrap0('mktime', v, time) : toEpoch(time);
}

const formatTimeWith = (name: string, location: Location): NativeFunction =>
  binary((budget, v, layout) => {
    const seconds = toFloat(v);
    const input = seconds === undefined ? v : brokenDownTime(seconds, location);
    if (!Array.isArray(input) || typeof layout !== 'string') return faults.type1(name, input, layout);
    const time = timeFromArray(input, location);
    if (typeof time === 'string') return faults.wrap1(name, input, layout, time);
    budget.step(layout.length * 8);
    const text = formatTime(time, layout);
    budget.allocate(text.length);
    return text;
  });

/** `0001-01-01T00:00:00Z`, which Go takes for "no time". */
const ZERO_TIME = -62_135_596_800;

function stringToTime(budget: Budget, v: unknown, layout: unknown): unknown {
  if (typeof v !== 'string' || typeof layout !== 'string') return faults.type1('strptime', v, layout);
  budget.step(v.length + layout.length);
  const seconds = parseTime(v, layout);
  if (typeof seconds === 'string') return faults.wrap1('strptime', v, layout, seconds);
  return seconds === ZERO_TIME ? faults.type1('strptime', v, layout) : brokenDownTime(seconds, UTC);
}

// Mathematics.

const isInfinite = (x: number): boolean => x === Number.POSITIVE_INFINITY || x === Number.NEGATIVE_INFINITY;

function signedRemainder(x: number, y: number): number {
  const rest = math.remainder(x, y);
  return rest === 0 ? math.copySign(rest, x) : rest;
}

const ignoringNaN =
  (choose: (x: number, y: number) => number) =>
  (x: number, y: number): number =>
    Number.isNaN(x) ? y : Number.isNaN(y) ? x : choose(x, y);

const loadExponent = (x: number, exponent: number): number =>
  math.ldexp(x, Math.abs(exponent) < 2 ** 63 ? Math.trunc(exponent) : Number.NEGATIVE_INFINITY);

function modf(v: unknown): unknown {
  const x = toFloat(v);
  if (x === undefined) return faults.type0('modf', v);
  if (isInfinite(x)) return [math.copySign(0, x), x];
  const whole = Math.trunc(x);
  return [math.copySign(x - whole, x), whole];
}

const MATH_1: Record<string, (x: number) => number> = {
  sin: math.sin,
  cos: math.cos,
  tan: math.tan,
  asin: math.asin,
  acos: math.acos,
  atan: math.atan,
  sinh: math.sinh,
  cosh: math.cosh,
  tanh: math.tanh,
  asinh: Math.asinh,
  acosh: Math.acosh,
  atanh: Math.atanh,
  floor: Math.floor,
  round: math.round,
  nearbyint: math.roundToEven,
  rint: math.roundToEven,
  ceil: Math.ceil,
  trunc: Math.trunc,
  significand: (x) => math.frexp(x)[0] * 2,
  fabs: Math.abs,
  sqrt: Math.sqrt,
  cbrt: math.cbrt,
  exp: math.exp,
  exp10: (x) => math.pow(10, x),
  exp2: math.exp2,
  expm1: Math.expm1,
  log: math.log,
  log10: math.log10,
  log1p: Math.log1p,
  log2: math.log2,
  logb: math.logb,
  gamma: special.gamma,
  tgamma: special.gamma,
  lgamma: special.lgamma,
  erf: special.erf,
  erfc: special.erfc,
  j0: special.j0,
  j1: special.j1,
  y0: special.y0,
  y1: special.y1,
};

const MATH_2: Record<string, (x: number, y: number) => number> = {
  atan2: math.atan2,
  copysign: math.copySign,
  drem: signedRemainder,
  fdim: (x, y) => Math.max(x - y, 0),
  fmax: ignoringNaN(Math.max),
  fmin: ignoringNaN(Math.min),
  fmod: (x, y) => x % y,
  hypot: math.hypot,
  jn: (order, x) => special.jn(toInt(order) as number, x),
  nextafter: math.nextAfter,
  nexttoward: math.nextAfter,
  remainder: math.remainder,
  ldexp: loadExponent,
  scalb: loadExponent,
  scalbln: loadExponent,
  yn: (order, x) => special.yn(toInt(order) as number, x),
  pow: math.pow,
};

const RANGE: NativeFunction = {
  argCounts: THREE_ARGUMENTS,
  iterates: true,
  run: (budget, _v, start, end, step) => {
    for (const x of [start, end, step]) if (!isNumber(x)) return faults.type0('range', x);
    return new RangeCursor(budget, start as JqNumber, end as JqNumber, step as JqNumber);
  },
};

/** Every function of gojq that is not written in jq, by name. Names with an underscore cannot be found by users. */
export const NATIVE_FUNCTIONS: ReadonlyMap<string, NativeFunction> = new Map<string, NativeFunction>([
  ['empty', compiled(0)],
  ['path', compiled(1)],
  ['env', compiled(0)],
  ['builtins', compiled(0)],
  ['input', compiled(0)],
  ['debug', compiled(1)],
  [
    'modulemeta',
    unary((_budget, v) =>
      typeof v === 'string'
        ? faults.message(`cannot load module: ${quote(v)}`)
        : faults.type0('modulemeta', v),
    ),
  ],
  ['abs', unary((_budget, v) => (isNumber(v) ? magnitude(v) : faults.type0('abs', v)))],
  ['length', unary(length)],
  ['utf8bytelength', onString('utf8bytelength', (text) => Buffer.byteLength(text))],
  ['keys', unary(keys)],
  ['has', binary((_budget, v, key) => has(v, key))],
  [
    'add',
    unary((budget, v) => {
      const values = valuesOf(budget, v);
      return values === undefined ? faults.type0('add', v) : addAll(budget, values);
    }),
  ],
  ['toboolean', unary((_budget, v) => toBoolean(v))],
  ['tonumber', keepingSpelling(unary((_budget, v) => toNumber(v)))],
  ['tostring', keepingSpelling(unary(toText))],
  ['type', unary((_budget, v) => typeOf(v))],
  [
    'reverse',
    unary((budget, v) => {
      if (!Array.isArray(v)) return faults.type0('reverse', v);
      budget.allocate(v.length * ARRAY_ITEM_BYTES);
      return v.toReversed();
    }),
  ],
  ['contains', binary(contains)],
  ['inside', binary((budget, v, x) => contains(budget, x, v))],
  ['indices', positions('indices')],
  ['index', positions('index')],
  ['rindex', positions('rindex')],
  ['startswith', onStrings('startswith', (text, start) => text.startsWith(start))],
  ['endswith', onStrings('endswith', (text, end) => text.endsWith(end))],
  [
    'ltrimstr',
    onStrings('ltrimstr', (text, start) => (text.startsWith(start) ? text.slice(start.length) : text)),
  ],
  ['rtrimstr', onStrings('rtrimstr', trimSuffix)],
  [
    'trimstr',
    onStrings('trimstr', (text, cut) =>
      trimSuffix(text.startsWith(cut) ? text.slice(cut.length) : text, cut),
    ),
  ],
  ['ltrim', onString('ltrim', trimStart)],
  ['rtrim', onString('rtrim', trimEnd)],
  ['trim', onString('trim', (text) => trimEnd(trimStart(text)))],
  [
    'explode',
    onString('explode', (text, budget) => {
      budget.allocate(text.length * ARRAY_ITEM_BYTES);
      return Array.from(text, (char) => char.codePointAt(0));
    }),
  ],
  ['implode', unary(implode)],
  [
    'split',
    binary((budget, v, separator) => {
      if (typeof v !== 'string') return faults.type0('split', v);
      return typeof separator === 'string'
        ? splitString(budget, v, separator)
        : faults.type0('split', separator);
    }),
  ],
  ['join', binary(join)],
  ['ascii_downcase', onString('ascii_downcase', (text) => text.replace(/[A-Z]+/g, (s) => s.toLowerCase()))],
  ['ascii_upcase', onString('ascii_upcase', (text) => text.replace(/[a-z]+/g, (s) => s.toUpperCase()))],
  ['tojson', keepingSpelling(unary((budget, v) => encodeJson(v, budget)))],
  ['fromjson', unary(fromJson)],
  ['format', binary(format)],
  ['_tohtml', textFormat(escapeHtml)],
  ['_touri', textFormat(percentEncode)],
  ['_tourid', textFormat(percentDecode)],
  ['_tocsv', rowFormat('csv', ',', (text) => `"${escapeCsv(text)}"`)],
  ['_totsv', rowFormat('tsv', '\t', escapeTsv)],
  ['_tosh', keepingSpelling(rowFormat('sh', ' ', (text) => `'${escapeShell(text)}'`))],
  ['_tobase64', textFormat((text) => Buffer.from(text).toString('base64'))],
  ['_tobase64d', textFormat(decodeBase64)],
  ['_index', operator(indexValue)],
  [
    '_slice',
    {
      argCounts: THREE_ARGUMENTS,
      run: (budget, _v, target, end, start) => slice(budget, target, end, start),
    },
  ],
  ['_plus', unary((_budget, v) => (isNumber(v) ? v : faults.unary('plus', v)))],
  ['_negate', unary((_budget, v) => negate(v))],
  ['_add', operator(add)],
  ['_subtract', operator(subtract)],
  ['_multiply', operator(multiply)],
  ['_divide', operator(divide)],
  ['_modulo', operator(modulo)],
  ['_alternative', keepingSpelling(operator((_budget, l, r) => (l === null || l === false ? r : l)))],
  ['_equal', comparison((order) => order === 0)],
  ['_notequal', comparison((order) => order !== 0)],
  ['_greater', comparison((order) => order > 0)],
  ['_less', comparison((order) => order < 0)],
  ['_greatereq', comparison((order) => order >= 0)],
  ['_lesseq', comparison((order) => order <= 0)],
  ['flatten', { argCounts: ZERO_OR_ONE_ARGUMENT, run: flatten }],
  ['_range', RANGE],
  ['min', bySelf(extremeBy('min', true))],
  ['_min_by', binary(extremeBy('min_by', true))],
  ['max', bySelf(extremeBy('max', false))],
  ['_max_by', binary(extremeBy('max_by', false))],
  ['sort', bySelf(sortBy('sort'))],
  ['_sort_by', binary(sortBy('sort_by'))],
  ['_group_by', binary(groupBy)],
  ['unique', bySelf(uniqueBy('unique'))],
  ['_unique_by', binary(uniqueBy('unique_by'))],
  ...Object.entries(MATH_1).map(([name, apply]) => [name, math1(name, apply)] as const),
  ...Object.entries(MATH_2).map(([name, apply]) => [name, math2(name, apply)] as const),
  ['fma', math3('fma', math.fma)],
  [
    'frexp',
    unary((_budget, v) => {
      const x = toFloat(v);
      return x === undefined ? faults.type0('frexp', v) : math.frexp(x);
    }),
  ],
  ['modf', unary((_budget, v) => modf(v))],
  ['infinite', unary(() => Number.POSITIVE_INFINITY)],
  ['isfinite', unary((_budget, v) => isNumber(v) && !isInfinite(Number(v)))],
  ['isinfinite', unary((_budget, v) => isNumber(v) && isInfinite(Number(v)))],
  ['nan', unary(() => Number.NaN)],
  [
    'isnan',
    unary((_budget, v) => (v === null ? false : isNumber(v) ? Number.isNaN(v) : faults.type0('isnan', v))),
  ],
  [
    'isnormal',
    unary((_budget, v) => {
      const x = Math.abs(toFloat(v) ?? 0);
      return x >= 2.2250738585072014e-308 && x <= Number.MAX_VALUE;
    }),
  ],
  ['getpath', binary(getPath)],
  ['setpath', keepingSpelling(ternary((budget, v, path, value) => setPath(budget, v, path, value)))],
  ['delpaths', binary((budget, v, paths) => deletePaths(budget, v, paths))],
  ['transpose', unary(transpose)],
  ['bsearch', binary(binarySearch)],
  ['gmtime', breakDown('gmtime', UTC)],
  ['localtime', breakDown('localtime', LOCAL)],
  ['mktime', unary(makeTime)],
  ['strftime', formatTimeWith('strftime', UTC)],
  ['strflocaltime', formatTimeWith('strflocaltime', LOCAL)],
  ['strptime', binary(stringToTime)],
  ['now', unary(() => Date.now() / 1000)],
  ['_match', { argCounts: THREE_ARGUMENTS, run: matchRegexp }],
  ['_captures', unary(captures)],
  [
    'error',
    {
      argCounts: ZERO_OR_ONE_ARGUMENT,
      keepsSpelling: true,
      run: (_budget, v, x) => faults.raised(x === undefined ? v : x),
    },
  ],
  [
    'halt_error',
    {
      argCounts: ZERO_OR_ONE_ARGUMENT,
      run: (_budget, v, code) =>
        code === undefined || isNumber(code) ? faults.halt(v) : faults.type0('halt_error', code),
    },
  ],
  ['halt', unary(() => faults.halt(null))],
]);

function trimSuffix(text: string, end: string): string {
  return end !== '' && text.endsWith(end) ? text.slice(0, -end.length) : text;
}
