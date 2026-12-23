/** What scalars mean in go-yaml v2 (`resolve.go`): YAML 1.1 booleans and octal numbers, but no base 60. */
import { formatFloat, MAX_INT64, MAX_UINT64 } from '../gotemplate/strconv.ts';
import { fromBytes } from '../gotemplate/text.ts';
import { toExactNumber } from '../json/index.ts';

/** Prefix of the tags that are written with `!!`. */
export const YAML_TAG_PREFIX = 'tag:yaml.org,2002:';

/**
 * The meaning of a scalar that is not simply its text. The value of a timestamp is its text, though, and that of a
 * binary may contain single bytes, see `fromBytes`.
 */
export interface Resolved {
  readonly type: 'binary' | 'bool' | 'float' | 'int' | 'null' | 'timestamp';
  readonly value: unknown;
}

const constants = (type: Resolved['type'], value: unknown, texts: string): [string, Resolved][] =>
  texts.split(' ').map((text) => [text, { type, value }]);

const CONSTANTS: ReadonlyMap<string, Resolved> = new Map([
  ...constants('bool', true, 'y Y yes Yes YES true True TRUE on On ON'),
  ...constants('bool', false, 'n N no No NO false False FALSE off Off OFF'),
  ...constants('null', null, ' ~ null Null NULL'),
  ...constants('float', Number.NaN, '.nan .NaN .NAN'),
  ...constants('float', Number.POSITIVE_INFINITY, '.inf .Inf .INF +.inf +.Inf +.INF'),
  ...constants('float', Number.NEGATIVE_INFINITY, '-.inf -.Inf -.INF'),
]);
const LONGEST_CONSTANT = 5;

const INTEGER = /^([-+]?)(0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|0[0-7]+|0|[1-9][0-9]*)$/;
const FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
/** In a number that starts with a dot, underscores must stand between digits. */
const DOT_FLOAT = /^\.[0-9]+(_[0-9]+)*([eE][-+]?[0-9]+(_[0-9]+)*)?$/;
const TIMESTAMP =
  /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt]\d{1,2}:\d{1,2}:\d{1,2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})| \d{1,2}:\d{1,2}:\d{1,2}(?:[.,]\d+)?)?$/;

const MIN_INT64 = -MAX_INT64 - 1n;

/** The meaning of an unquoted scalar without a tag. `undefined` means that it is a string. */
export function resolvePlain(text: string): Resolved | undefined {
  const first = text.charCodeAt(0);
  const isDigit = first >= 48 && first <= 57;
  const isDot = first === 46;
  if (!isDigit && !isDot && first !== 43 && first !== 45) {
    return text.length > LONGEST_CONSTANT ? undefined : CONSTANTS.get(text);
  }
  if (!isDigit) {
    const constant = CONSTANTS.get(text);
    if (constant) return constant;
  } else if (TIMESTAMP.test(text) && isValidDate(text)) {
    return { type: 'timestamp', value: text };
  }
  const digits = text.includes('_') ? text.replaceAll('_', '') : text;
  const integer = isDot ? undefined : parseInteger(digits);
  if (integer !== undefined) return { type: 'int', value: integer };
  if (isDot ? !DOT_FLOAT.test(text) : !FLOAT.test(digits)) return undefined;
  const value = Number(digits);
  return Number.isFinite(value) ? { type: 'float', value } : undefined;
}

/** Go's `ParseInt`, or else `ParseUint`, with the base taken from the prefix. */
function parseInteger(text: string): number | bigint | undefined {
  const [, sign, literal] = INTEGER.exec(text) ?? [];
  if (literal === undefined) return undefined;
  const digits = /^0[0-7]/.test(literal) ? `0o${literal.slice(1)}` : literal;
  if (digits.length < 16) {
    const small = Number(digits);
    return sign === '-' && small !== 0 ? -small : small;
  }
  const value = sign === '-' ? -BigInt(digits) : BigInt(digits);
  return value < MIN_INT64 || value > (sign === '' ? MAX_UINT64 : MAX_INT64)
    ? undefined
    : toExactNumber(value);
}

function isValidDate(text: string): boolean {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = text
    .split(/[-Tt: .,Z+]/)
    .slice(0, 6)
    .map(Number);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * The meaning of a scalar with a tag; `undefined` means a string. A text that does not fit its tag gives an error
 * message.
 */
export function resolveTagged(tag: string, text: string): Resolved | undefined | string {
  if (!tag.startsWith(YAML_TAG_PREFIX)) return undefined;
  const wanted = tag.slice(YAML_TAG_PREFIX.length);
  if (wanted === 'binary') return decodeBinary(text);
  if (!['bool', 'float', 'int', 'null', 'timestamp'].includes(wanted)) return undefined;
  let resolved = resolvePlain(text);
  if (resolved?.type === 'timestamp' && wanted !== 'timestamp') resolved = undefined;
  if (resolved?.type === wanted) return resolved;
  if (wanted === 'float' && resolved?.type === 'int') {
    const { value } = resolved;
    if (typeof value === 'number' || (typeof value === 'bigint' && value <= MAX_INT64)) {
      return { type: 'float', value: Number(value) };
    }
  }
  return `cannot decode !!${resolved?.type ?? 'str'} \`${text}\` as a !!${wanted}`;
}

function decodeBinary(text: string): Resolved | string {
  const encoded = text.replace(/[\r\n]/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    return '!!binary value contains invalid base64 data';
  }
  return { type: 'binary', value: fromBytes(Buffer.from(encoded, 'base64')) };
}

/** A number as go-yaml prints it. */
export function formatYamlFloat(value: number): string {
  const text = formatFloat(value, 'g', -1);
  if (text.endsWith('Inf')) return text.startsWith('-') ? '-.inf' : '.inf';
  return text === 'NaN' ? '.nan' : text;
}

/** A number as a key in JSON. `sigs.k8s.io/yaml` prints it with the precision of 32 bits. */
export function formatFloatKey(value: number): string {
  const single = Math.fround(value);
  if (!Number.isFinite(single) || single === 0) return formatYamlFloat(single);
  let digits = 0;
  while (Math.fround(Number(single.toExponential(digits))) !== single) digits++;
  return formatYamlFloat(Number(single.toExponential(digits)));
}
