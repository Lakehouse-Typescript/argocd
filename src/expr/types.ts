/** The Go types that the checker works out for the parts of an expression. */

export type Kind =
  | 'bool'
  | 'int'
  | 'int64'
  | 'uint8'
  | 'float64'
  | 'string'
  | 'slice'
  | 'map'
  | 'struct'
  | 'ptr'
  | 'func'
  | 'interface';

/** A Go type. Types are equal when their names are. */
export interface GoType {
  /** As Go prints it, such as `map[string]interface {}`. */
  readonly name: string;
  readonly kind: Kind;
  /** Of maps. */
  readonly key?: GoType;
  /** Of slices, maps and pointers. */
  readonly elem?: GoType;
  /** Of functions. */
  readonly signature?: Signature;
}

export interface Signature {
  readonly params: readonly GoType[];
  readonly results: readonly GoType[];
  readonly isVariadic: boolean;
}

const basic = (kind: Kind, name: string = kind): GoType => ({ name, kind });

export const slice = (elem: GoType): GoType => ({ name: `[]${elem.name}`, kind: 'slice', elem });

export const map = (key: GoType, elem: GoType): GoType => ({
  name: `map[${key.name}]${elem.name}`,
  kind: 'map',
  key,
  elem,
});

/** A function type. The last parameter of a variadic function is a slice. */
export function func(params: readonly GoType[], results: readonly GoType[], isVariadic = false): GoType {
  const names = params.map(({ name }, i) =>
    isVariadic && i === params.length - 1 ? name.replace('[]', '...') : name,
  );
  const [first] = results;
  const result =
    results.length > 1
      ? ` (${results.map(({ name }) => name).join(', ')})`
      : first === undefined
        ? ''
        : ` ${first.name}`;
  return {
    name: `func(${names.join(', ')})${result}`,
    kind: 'func',
    signature: { params, results, isVariadic },
  };
}

export const ANY: GoType = basic('interface', 'interface {}');
export const ERROR: GoType = basic('interface', 'error');
export const BOOL: GoType = basic('bool');
export const INT: GoType = basic('int');
export const INT64: GoType = basic('int64');
export const FLOAT: GoType = basic('float64');
export const STRING: GoType = basic('string');
export const BYTES: GoType = slice(basic('uint8'));
export const ANYS: GoType = slice(ANY);
export const STRINGS: GoType = slice(STRING);
export const STRING_MAP: GoType = map(STRING, ANY);
export const TIME: GoType = basic('struct', 'time.Time');
export const DURATION: GoType = basic('int64', 'time.Duration');
export const MONTH: GoType = basic('int', 'time.Month');
export const WEEKDAY: GoType = basic('int', 'time.Weekday');
export const LOCATION: GoType = {
  name: '*time.Location',
  kind: 'ptr',
  elem: basic('struct', 'time.Location'),
};

/** What is known about a value before the expression runs. */
export interface Nature {
  /** Absent when nothing is known, and for nil. */
  readonly type?: GoType | undefined;
  readonly isNil?: boolean;
  /** For arrays, what is known about the elements; for predicates, about the result. */
  readonly of?: Nature;
  /** The name of the built-in function this is. */
  readonly builtin?: string;
  /** True for a method, whose first parameter is the receiver. */
  readonly isMethod?: boolean;
}

export const UNKNOWN: Nature = {};
export const NIL: Nature = { isNil: true };

export const isUnknown = ({ type, isNil }: Nature): boolean =>
  type === undefined ? isNil !== true : type.name === ANY.name;

/** What messages call the type of a value. */
export const natureName = ({ type }: Nature): string => type?.name ?? 'unknown';

/** Follows pointers. */
export const dereference = (nature: Nature): Nature =>
  nature.type?.kind === 'ptr' ? { type: nature.type.elem } : nature;

export const isInteger = ({ type }: Nature): boolean =>
  type !== undefined && ['int', 'int64', 'uint8'].includes(type.name);
export const isNumber = (nature: Nature): boolean => isInteger(nature) || nature.type?.name === FLOAT.name;
export const isBool = ({ type }: Nature): boolean => type?.kind === 'bool';
export const isString = ({ type }: Nature): boolean => type?.kind === 'string';
export const isArray = ({ type }: Nature): boolean => type?.kind === 'slice';
export const isMap = ({ type }: Nature): boolean => type?.kind === 'map';
export const isTime = ({ type }: Nature): boolean => type?.name === TIME.name;
export const isDuration = ({ type }: Nature): boolean => type?.name === DURATION.name;

export const arrayOf = (element: Nature): Nature => ({ type: ANYS, of: element });

/** What is known about the elements of an array or map. */
export function elementOf({ type, of }: Nature): Nature {
  if (type?.kind === 'slice' && of !== undefined) return of;
  return type?.kind === 'slice' || type?.kind === 'map' ? { type: type.elem } : UNKNOWN;
}

/** Kinds that nil belongs to. */
const NILABLE = new Set<Kind>(['ptr', 'interface', 'func', 'map', 'slice']);

export function isAssignable(from: Nature, to: Nature): boolean {
  if (from.isNil && to.type !== undefined && NILABLE.has(to.type.kind)) return true;
  if (from.type === undefined || to.type === undefined) return false;
  return to.type.name === ANY.name || to.type.name === from.type.name;
}

/** True when `==` may compare the two. */
export const isComparable = (a: Nature, b: Nature): boolean =>
  isUnknown(a) ||
  isUnknown(b) ||
  a.isNil === true ||
  b.isNil === true ||
  [isNumber, isDuration, isTime, isArray].some((check) => check(a) && check(b)) ||
  isAssignable(a, b);

/** True when one of the two is unknown, and the other is unknown too or passes one of the checks. */
export function mayFit(a: Nature, b: Nature, ...checks: ((nature: Nature) => boolean)[]): boolean {
  if (isUnknown(a)) return isUnknown(b) || checks.some((check) => check(b));
  return isUnknown(b) && checks.some((check) => check(a));
}
