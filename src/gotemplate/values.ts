/**
 * The values a template works with.
 *
 * | Go                          | here                                             |
 * | --------------------------- | ------------------------------------------------ |
 * | `nil`                       | `null`                                           |
 * | `string`, `bool`, `float64` | `string`, `boolean`, `number`                    |
 * | every integer type          | {@link GoInt}                                    |
 * | slices                      | {@link GoSlice}                                  |
 * | maps with string keys       | {@link GoMap}                                    |
 * | structs and pointers        | {@link GoObject}                                 |
 * | functions                   | {@link GoFunction}                               |
 *
 * Plain JSON (`{}`, `[]`, numbers) is converted by {@link toGoValue}, one level at a time and on first use, so
 * passing a large document costs nothing until a template looks at it. The caller's objects are never changed.
 *
 * Types are written the way Go's `%T` prints them, for example `map[string]interface {}`.
 */

import { ArgoError } from '../errors.ts';
import type { CallContext } from './context.ts';
import { compareText, fromCaller } from './text.ts';

/** `interface {}`, the type of a value inside decoded JSON. */
export const ANY = 'interface {}';

/** An error raised by a function or by the Go runtime; the engine adds the position in the template. */
export class GoError extends Error {}

/** The integer types a template can meet. */
export type IntType =
  'int' | 'int32' | 'int64' | 'uint32' | 'uint64' | 'uint8' | 'time.Duration' | 'time.Month' | 'time.Weekday';

const INT_KINDS: Readonly<Record<IntType, string>> = {
  int: 'int',
  int32: 'int32',
  int64: 'int64',
  uint32: 'uint32',
  uint64: 'uint64',
  uint8: 'uint8',
  'time.Duration': 'int64',
  'time.Month': 'int',
  'time.Weekday': 'int',
};

/** A Go integer. Arithmetic on {@link GoInt.value} must be wrapped again by constructing a new one. */
export class GoInt {
  /** The Go type, which decides how the number prints. */
  readonly type: IntType;
  /** The value, always within the range of the type. */
  readonly value: bigint;

  constructor(type: IntType, value: bigint | number) {
    const wide = typeof value === 'bigint' ? value : BigInt(value);
    this.type = type;
    const kind = INT_KINDS[type];
    if (kind === 'uint64') this.value = BigInt.asUintN(64, wide);
    else if (kind === 'uint32') this.value = BigInt.asUintN(32, wide);
    else if (kind === 'uint8') this.value = BigInt.asUintN(8, wide);
    else this.value = BigInt.asIntN(kind === 'int32' ? 32 : 64, wide);
  }

  /** `int`, `int64`, `uint8`...: the type without its name. */
  get kind(): string {
    return INT_KINDS[this.type];
  }

  /** True for the unsigned types. */
  get unsigned(): boolean {
    return this.kind[0] === 'u';
  }
}

const SMALL_INTS = Array.from({ length: 256 }, (_, i) => new GoInt('int', i));

/** A Go `int`, the type of integer literals in a template. */
export function goInt(value: number | bigint): GoInt {
  if (typeof value === 'number' && value >= 0 && value < 256)
    return SMALL_INTS[value] ?? new GoInt('int', value);
  return new GoInt('int', value);
}

/** A Go `int64`, the type sprig's arithmetic returns. */
export function goInt64(value: number | bigint): GoInt {
  return new GoInt('int64', value);
}

/** Converts a float64 to int64 as amd64 does: towards zero, and the minimum value when it does not fit. */
export function floatToInt64(value: number): bigint {
  const whole = Math.trunc(value);
  return whole >= -(2 ** 63) && whole < 2 ** 63 ? BigInt(whole) : -(1n << 63n);
}

/** A complex constant such as `1i`. */
export class GoComplex {
  readonly real: number;
  readonly imaginary: number;

  constructor(real: number, imaginary: number) {
    this.real = real;
    this.imaginary = imaginary;
  }
}

/** Allocation sizes of Go's memory allocator up to 32 KiB, which decide the capacity `append` leaves. */
const SIZE_CLASSES = [
  8, 16, 24, 32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192, 208, 224, 240, 256, 288, 320, 352, 384, 416,
  448, 480, 512, 576, 640, 704, 768, 896, 1024, 1152, 1280, 1408, 1536, 1792, 2048, 2304, 2688, 3072, 3200,
  3456, 4096, 4864, 5120, 5376, 6144, 6528, 6784, 6912, 8192, 9472, 9728, 10240, 10880, 12288, 13568, 14336,
  16384, 18432, 19072, 20480, 21760, 24576, 27264, 28672, 32768,
];

/** The capacity of a `[]interface {}` of capacity `capacity` after `append` made it `length` long. */
export function grownCapacity(capacity: number, length: number): number {
  if (length <= capacity) return capacity;
  let wanted = capacity * 2;
  if (length > wanted) wanted = length;
  else if (capacity >= 256) for (wanted = capacity; wanted < length; ) wanted += (wanted + 768) >> 2;
  const header = wanted * 16 > 512 ? 8 : 0;
  const bytes = wanted * 16 + header;
  const size =
    bytes <= 32768 ? SIZE_CLASSES.find((c) => c >= bytes)! - header : Math.ceil((wanted * 16) / 8192) * 8192;
  return Math.floor(size / 16);
}

function decodedCapacity(length: number): number {
  let capacity = 0;
  while (capacity < length) capacity = grownCapacity(capacity, capacity + 1);
  return capacity;
}

/** A Go slice. Immutable: every sprig function that changes a list returns a new one. */
export class GoSlice {
  /** The type of the elements. */
  readonly elem: string;
  /** The number of elements. */
  readonly length: number;
  /** How far `slice` may reach; elements after {@link length} are the zero value or what was cut off. */
  readonly capacity: number;
  /** True for a nil slice, which prints like an empty one but encodes to `null`. */
  readonly isNil: boolean;
  readonly #items: unknown[];
  readonly #offset: number;

  /** `items` belongs to the slice from here on; `null` makes a nil slice. */
  constructor(elem: string, items: unknown[] | null, capacity = 0, offset = 0, length?: number) {
    this.elem = elem;
    this.isNil = items === null;
    this.#items = items ?? [];
    this.#offset = offset;
    this.length = length ?? this.#items.length - offset;
    this.capacity = Math.max(capacity, this.length);
  }

  /** A `[]interface {}` with the spare capacity Go's JSON and YAML decoders leave. */
  static decoded(items: unknown[]): GoSlice {
    return new GoSlice(ANY, items, decodedCapacity(items.length));
  }

  /** The Go type. */
  get type(): string {
    return `[]${this.elem}`;
  }

  /** The element at `index`, which must be below the capacity. */
  at(index: number): Value {
    const at = this.#offset + index;
    if (at >= this.#items.length) return zeroValue(this.elem);
    const item = this.#items[at];
    const value = toGoValue(item);
    if (value !== item) this.#items[at] = value;
    return value;
  }

  /** The elements as an array the caller may change. */
  toArray(): Value[] {
    return Array.from({ length: this.length }, (_, i) => this.at(i));
  }

  /** `slice[start:end:limit]`, sharing the elements. The caller has checked `start <= end <= limit <= capacity`. */
  slice(start: number, end: number, limit = this.capacity): GoSlice {
    if (this.isNil) return this;
    return new GoSlice(this.elem, this.#items, limit - start, this.#offset + start, end - start);
  }
}

/** A Go map with string keys. Mutable, because sprig's `set`, `unset` and `merge` change a map in place. */
export class GoMap {
  /** The type of the values. */
  readonly elem: string;
  /** True for a nil map, which can be read but not written. */
  readonly isNil: boolean;
  readonly #entries: Map<string, unknown>;

  constructor(elem: string = ANY, entries: Iterable<readonly [string, unknown]> | null = []) {
    this.elem = elem;
    this.isNil = entries === null;
    this.#entries = new Map(entries);
  }

  /** The Go type. */
  get type(): string {
    return `map[string]${this.elem}`;
  }

  /** The number of entries. */
  get size(): number {
    return this.#entries.size;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** The value of `key`; `undefined` when the map has no such entry. */
  get(key: string): Value | undefined {
    const raw = this.#entries.get(key);
    if (raw === undefined) return this.#entries.has(key) ? null : undefined;
    const value = toGoValue(raw);
    if (value !== raw) this.#entries.set(key, value);
    return value;
  }

  set(key: string, value: Value): void {
    if (this.isNil) throw new GoError('assignment to entry in nil map');
    this.#entries.set(key, value);
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  /** The keys in byte order. Go ranges over a map in this order in templates and in random order elsewhere. */
  keys(): string[] {
    return [...this.#entries.keys()].sort(compareText);
  }
}

/** A field of a struct. */
export interface GoField {
  readonly name: string;
  /** The declared Go type. */
  readonly type: string;
  readonly value: Value;
}

/** A Go struct value, or a pointer to one. */
export abstract class GoObject {
  /** The Go type, for example `time.Time` or `*semver.Version`. */
  abstract readonly type: string;

  /** The fields in declaration order, unexported ones included. */
  fields(): readonly GoField[] {
    return [];
  }

  /** The method called `name`, when the type has it. */
  method(_name: string): GoFunction | undefined {
    return undefined;
  }

  /** The result of `String()`, when the type has that method. */
  goString(): string | undefined {
    return undefined;
  }

  /** The result of `GoString()`, used by `%#v`, when the type has that method. */
  goSyntax(): string | undefined {
    return undefined;
  }

  /** What `encoding/json` encodes in place of the value. */
  toJson(): Value {
    return new GoMap(
      ANY,
      this.fields()
        .filter((f) => isExported(f.name))
        .map((f) => [f.name, f.value] as const),
    );
  }

  /** Go's `==`. */
  equals(other: GoObject): boolean {
    return this === other;
  }
}

/** True when a Go name starts with an upper-case letter. */
export function isExported(name: string): boolean {
  return /^\p{Lu}/u.test(name);
}

/** A struct assembled by the caller, for example the commit metadata offered to notification templates. */
export class GoStruct extends GoObject {
  readonly type: string;
  readonly #fields: readonly GoField[];
  readonly #methods: ReadonlyMap<string, GoFunction>;

  /** `type` is the Go type name; a leading `*` makes it a pointer. */
  constructor(
    type: string,
    fields: readonly GoField[],
    methods: Iterable<readonly [string, GoFunction]> = [],
  ) {
    super();
    this.type = type;
    this.#fields = fields.map((f) => ({ ...f, value: toGoValue(f.value) }));
    this.#methods = new Map(methods);
  }

  override fields(): readonly GoField[] {
    return this.#fields;
  }

  override method(name: string): GoFunction | undefined {
    return this.#methods.get(name);
  }
}

/** A nil pointer of a known type. */
export class GoNil {
  readonly type: string;

  constructor(type: string) {
    this.type = type;
  }
}

/** A function a template can call. Create one with `defineFunction`. */
export class GoFunction {
  /** The parameter types; the last one is the element type when the function is variadic. */
  readonly parameters: readonly string[];
  readonly variadic: boolean;
  /** The type of the result. */
  readonly result: string;
  readonly call: (context: CallContext, args: readonly unknown[]) => Value | Ref;
  /** Why templates cannot call the function: Go only allows one result, or a result and an error. */
  readonly uncallable: string | undefined;

  constructor(
    parameters: readonly string[],
    variadic: boolean,
    result: string,
    call: (context: CallContext, args: readonly unknown[]) => Value | Ref,
    uncallable?: string,
  ) {
    this.parameters = parameters;
    this.variadic = variadic;
    this.result = result;
    this.call = call;
    this.uncallable = uncallable;
  }

  /** The Go type, for example `func(string, ...int) string`. */
  get type(): string {
    const last = this.parameters.length - 1;
    const list = this.parameters.map((p, i) => (this.variadic && i === last ? `...${p}` : p)).join(', ');
    return `func(${list}) ${this.result}`;
  }
}

/** A Go value. */
export type Value =
  null | string | boolean | number | GoInt | GoComplex | GoSlice | GoMap | GoObject | GoNil | GoFunction;

/**
 * What Go calls a `reflect.Value`: a value plus whether it was found in a place of type `interface {}`, or
 * nothing at all (`valid: false`), which is what a missing map key gives.
 */
export class Ref {
  readonly valid: boolean;
  readonly value: Value;
  /** True when the static type is `interface {}`; error messages show that type instead of the inner one. */
  readonly boxed: boolean;

  private constructor(valid: boolean, value: Value, boxed: boolean) {
    this.valid = valid;
    this.value = value;
    this.boxed = boxed;
  }

  /** The zero `reflect.Value`. */
  static readonly none = new Ref(false, null, false);

  /** A value whose static type is its own type. */
  static of(value: Value): Ref {
    return value === null ? Ref.none : new Ref(true, value, false);
  }

  /** A value read from a place with static type `type`. */
  static typed(type: string, value: Value): Ref {
    return type === ANY ? new Ref(true, value, true) : Ref.of(value);
  }

  /** The value inside an `interface {}`. */
  unboxed(): Ref {
    return this.boxed ? Ref.of(this.value) : this;
  }

  /** The static type. */
  get type(): string {
    return this.boxed ? ANY : typeOf(this.value);
  }
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || Object.getPrototypeOf(prototype) === null;
}

/**
 * Converts plain JSON to a Go value: numbers become float64, a `bigint` becomes int64, arrays and objects become
 * `[]interface {}` and `map[string]interface {}`. Values that are Go values already are returned as they are.
 */
export function toGoValue(value: unknown): Value {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
      return value;
    case 'undefined':
      return null;
    case 'bigint':
      return goInt64(value);
    case 'object':
      break;
    default:
      throw new ArgoError('TEMPLATE_FAILED', `a template cannot use a value of type ${typeof value}`);
  }
  if (value === null || isGoValue(value)) return value;
  if (Array.isArray(value)) return GoSlice.decoded(value.map(callerItem));
  if (value instanceof Map) return new GoMap(ANY, callerEntries(value));
  if (isPlainObject(value)) return new GoMap(ANY, callerEntries(Object.entries(value)));
  throw new ArgoError('TEMPLATE_FAILED', `a template cannot use a value of class ${value.constructor.name}`);
}

function callerItem(value: unknown): unknown {
  return typeof value === 'string' ? fromCaller(value) : value;
}

function* callerEntries(
  entries: Iterable<readonly [unknown, unknown]>,
): Iterable<readonly [string, unknown]> {
  for (const [key, value] of entries) {
    if (value !== undefined) yield [fromCaller(String(key)), callerItem(value)];
  }
}

function isGoValue(value: object): value is Exclude<Value, null | string | boolean | number> {
  return (
    value instanceof GoMap ||
    value instanceof GoSlice ||
    value instanceof GoInt ||
    value instanceof GoObject ||
    value instanceof GoFunction ||
    value instanceof GoNil ||
    value instanceof GoComplex
  );
}

/** A `[]string`, for example the path segments the git generator offers. */
export function stringSlice(items: readonly string[]): GoSlice {
  return new GoSlice('string', [...items]);
}

/** A `map[string]string`, for example the labels the cluster generator offers. */
export function stringMap(entries: Iterable<readonly [string, string]>): GoMap {
  return new GoMap('string', entries);
}

/** Go's `%T`; `<nil>` for nil. */
export function typeOf(value: Value): string {
  if (value === null) return '<nil>';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'bool';
    case 'number':
      return 'float64';
    default:
      return value instanceof GoComplex ? 'complex128' : value.type;
  }
}

/** Go's `reflect.Kind` of a type name. */
export function kindOfType(type: string): string {
  if (type.startsWith('[]')) return 'slice';
  if (type.startsWith('map[')) return 'map';
  if (type.startsWith('*')) return 'ptr';
  if (type.startsWith('func(')) return 'func';
  if (type === ANY) return 'interface';
  if (Object.hasOwn(INT_KINDS, type)) return INT_KINDS[type as IntType];
  if (type === 'string' || type === 'bool' || type === 'float64' || type === 'complex128') return type;
  return 'struct';
}

/** Go's `reflect.Kind` of a value; `invalid` for nil. */
export function kindOf(value: Value): string {
  return value === null ? 'invalid' : kindOfType(typeOf(value));
}

/** The zero value of a type. */
export function zeroValue(type: string): Value {
  switch (kindOfType(type)) {
    case 'string':
      return '';
    case 'bool':
      return false;
    case 'float64':
      return 0;
    case 'slice':
      return new GoSlice(type.slice(2), null);
    case 'map':
      return new GoMap(type.slice('map[string]'.length), null);
    case 'ptr':
    case 'func':
      return new GoNil(type);
    case 'interface':
    case 'struct':
      return null;
    default:
      return new GoInt(type as IntType, 0);
  }
}

/** True when nil can be assigned to a place of this type. */
export function canBeNil(type: string): boolean {
  const kind = kindOfType(type);
  return kind === 'interface' || kind === 'map' || kind === 'slice' || kind === 'ptr' || kind === 'func';
}

/** True for the zero value of a type and for anything empty: Go's `template.IsTrue`, inverted. */
export function isEmpty(value: Value): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
      return value === '';
    case 'boolean':
      return !value;
    case 'number':
      return value === 0;
    default:
  }
  if (value instanceof GoInt) return value.value === 0n;
  if (value instanceof GoSlice) return value.length === 0;
  if (value instanceof GoMap) return value.size === 0;
  if (value instanceof GoComplex) return value.real === 0 && value.imaginary === 0;
  return value instanceof GoNil;
}

/** `reflect.DeepEqual`. */
export function deepEqual(a: Value, b: Value, spend: (steps: number) => void): boolean {
  spend(1);
  if (a === b) return true;
  if (typeOf(a) !== typeOf(b)) return false;
  if (a instanceof GoInt && b instanceof GoInt) return a.value === b.value;
  if (a instanceof GoSlice && b instanceof GoSlice) {
    if (a.isNil !== b.isNil || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a.at(i), b.at(i), spend)) return false;
    return true;
  }
  if (a instanceof GoMap && b instanceof GoMap) {
    if (a.isNil !== b.isNil || a.size !== b.size) return false;
    return a.keys().every((key) => {
      const other = b.get(key);
      return other !== undefined && deepEqual(a.get(key)!, other, spend);
    });
  }
  if (a instanceof GoComplex && b instanceof GoComplex)
    return a.real === b.real && a.imaginary === b.imaginary;
  if (a instanceof GoObject && b instanceof GoObject) {
    const x = a.fields();
    const y = b.fields();
    return x.length === y.length && x.every((f, i) => deepEqual(f.value, y[i]!.value, spend));
  }
  return a instanceof GoNil && b instanceof GoNil;
}
