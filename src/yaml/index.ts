/**
 * YAML with the semantics of `sigs.k8s.io/yaml` (go-yaml v2), the library Argo CD and kubectl use: YAML 1.1
 * booleans and octal numbers on input, sorted keys and the same quoting on output.
 */
import {
  defineMappingTag,
  defineScalarTag,
  defineSequenceTag,
  loadAll,
  mergeTag,
  NOT_RESOLVED,
  Schema,
  YAMLException,
} from 'js-yaml';
import { ArgoError } from '../errors.ts';
import { isObject, type JsonObject, parseJson, setOwn, toExactNumber } from '../json/index.ts';

const CONSTANTS = new Map<string, unknown>([
  ...['y', 'Y', 'yes', 'Yes', 'YES', 'true', 'True', 'TRUE', 'on', 'On', 'ON'].map((s) => [s, true] as const),
  ...['n', 'N', 'no', 'No', 'NO', 'false', 'False', 'FALSE', 'off', 'Off', 'OFF'].map(
    (s) => [s, false] as const,
  ),
  ...['', '~', 'null', 'Null', 'NULL'].map((s) => [s, null] as const),
  ...['.nan', '.NaN', '.NAN'].map((s) => [s, Number.NaN] as const),
  ...['.inf', '.Inf', '.INF', '+.inf', '+.Inf', '+.INF'].map((s) => [s, Number.POSITIVE_INFINITY] as const),
  ...['-.inf', '-.Inf', '-.INF'].map((s) => [s, Number.NEGATIVE_INFINITY] as const),
]);

const YAML_FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
const GO_FLOAT = /^\.[0-9_]*([eE][-+]?[0-9]+)?$/;
const TIMESTAMP =
  /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt]\d{1,2}:\d{1,2}:\d{1,2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})| \d{1,2}:\d{1,2}:\d{1,2}(?:[.,]\d+)?)?$/;
const BASE60 = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;
const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;
const MAX_UINT64 = 2n ** 64n - 1n;

function parseGoInteger(text: string): number | bigint | undefined {
  const match = /^([-+]?)(0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|0[0-7]+|0|[1-9][0-9]*)$/.exec(text);
  if (!match) return undefined;
  let digits = match[2]!;
  if (digits.length > 1 && digits[0] === '0' && /[0-7]/.test(digits[1]!)) digits = `0o${digits.slice(1)}`;
  if (digits.length < 16) {
    const small = Number(digits);
    return match[1] === '-' && small !== 0 ? -small : small;
  }
  const magnitude = BigInt(digits);
  const value = match[1] === '-' ? -magnitude : magnitude;
  if (value < MIN_INT64 || value > MAX_UINT64) return undefined;
  return toExactNumber(value);
}

type Resolved = { kind: 'string' | 'timestamp' | 'other'; value: unknown };
const NO_MATCH: Resolved = { kind: 'string', value: undefined };

/** What an untagged plain scalar means in go-yaml v2. */
function resolvePlain(text: string): Resolved {
  const first = text.charCodeAt(0);
  const isDigit = first >= 48 && first <= 57;
  const isSign = first === 43 || first === 45;
  if (!isDigit && !isSign && first !== 46) {
    if (text.length > 5) return NO_MATCH;
    return CONSTANTS.has(text) ? { kind: 'other', value: CONSTANTS.get(text) } : NO_MATCH;
  }
  if (CONSTANTS.has(text)) return { kind: 'other', value: CONSTANTS.get(text) };
  if (first === 46) {
    const plain = text.replaceAll('_', '');
    return GO_FLOAT.test(text) && plain === text && /\d/.test(text)
      ? { kind: 'other', value: Number(text) }
      : NO_MATCH;
  }
  if (isDigit && TIMESTAMP.test(text) && isValidDate(text)) return { kind: 'timestamp', value: text };
  const plain = text.includes('_') ? text.replaceAll('_', '') : text;
  const integer = parseGoInteger(plain);
  if (integer !== undefined) return { kind: 'other', value: integer };
  if (YAML_FLOAT.test(plain)) {
    const value = Number(plain);
    if (Number.isFinite(value)) return { kind: 'other', value };
  }
  return NO_MATCH;
}

function isValidDate(text: string): boolean {
  const [year, month, day, hour = 0, minute = 0, second = 0] = text
    .split(/[-Tt: .,Z+]/)
    .slice(0, 6)
    .map(Number) as [number, number, number, number?, number?, number?];
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const plainTag = defineScalarTag<unknown>('tag:argocd-typescript:plain', {
  implicit: true,
  resolve: (source) => {
    const resolved = resolvePlain(source);
    return resolved === NO_MATCH || resolved.kind === 'timestamp' ? NOT_RESOLVED : resolved.value;
  },
  identify: () => false,
});

function explicitScalar(
  name: string,
  accept: (value: unknown) => boolean,
): ReturnType<typeof defineScalarTag> {
  return defineScalarTag<unknown>(`tag:yaml.org,2002:${name}`, {
    resolve: (source) => {
      const { value } = resolvePlain(source);
      if (value !== undefined && accept(value)) return value;
      throw new ArgoError('YAML_INVALID', `yaml: cannot decode !!str \`${source}\` as a !!${name}`);
    },
    identify: () => false,
  });
}

const string = defineScalarTag<string>('tag:yaml.org,2002:str', {
  resolve: (source) => source,
  identify: () => false,
});
const anyScalar = defineScalarTag<string>('', {
  matchByTagPrefix: true,
  resolve: (source) => source,
  identify: () => false,
});
const binary = defineScalarTag<string>('tag:yaml.org,2002:binary', {
  resolve: (source) => Buffer.from(source.replace(/\s/g, ''), 'base64').toString('utf8'),
  identify: () => false,
});
const timestamp = defineScalarTag<string>('tag:yaml.org,2002:timestamp', {
  resolve: (source) => source,
  identify: () => false,
});

function sequence(name: string, prefix = false): ReturnType<typeof defineSequenceTag<unknown[]>> {
  return defineSequenceTag<unknown[]>(name, {
    matchByTagPrefix: prefix,
    create: () => [],
    addItem: (carrier, item) => {
      carrier.push(item);
    },
    identify: () => false,
  });
}

function keyText(key: unknown): string {
  if (typeof key === 'string') return key;
  if (typeof key === 'boolean') return String(key);
  if (typeof key === 'number')
    return Number.isSafeInteger(key) && !Object.is(key, -0) ? String(key) : formatGoFloat(key, true);
  if (typeof key === 'bigint' && key <= MAX_INT64) return String(key);
  throw new ArgoError('YAML_INVALID', `unsupported map key of type: ${key === null ? 'null' : typeof key}`);
}

function mapping(name: string, prefix = false): ReturnType<typeof defineMappingTag<JsonObject>> {
  return defineMappingTag<JsonObject>(name, {
    matchByTagPrefix: prefix,
    create: () => ({}),
    addPair: (carrier, key, value) => {
      setOwn(carrier, keyText(key), value);
      return '';
    },
    has: (carrier, key) => Object.hasOwn(carrier, keyText(key)),
    keys: (result) => Object.keys(result),
    get: (result, key) => result[keyText(key)],
    identify: () => false,
  });
}

const GO_SCHEMA = new Schema([
  mergeTag,
  plainTag,
  string,
  binary,
  timestamp,
  explicitScalar('null', (value) => value === null),
  explicitScalar('bool', (value) => typeof value === 'boolean'),
  explicitScalar('int', (value) => typeof value === 'bigint' || Number.isInteger(value)),
  explicitScalar('float', (value) => typeof value === 'number' || typeof value === 'bigint'),
  sequence('tag:yaml.org,2002:seq'),
  mapping('tag:yaml.org,2002:map'),
  anyScalar,
  sequence('', true),
  mapping('', true),
]);

function load(text: string): unknown[] {
  try {
    return loadAll(text, { schema: GO_SCHEMA, json: true, maxAliases: 10_000 });
  } catch (error) {
    if (error instanceof ArgoError) throw error;
    const reason =
      error instanceof YAMLException && error.mark
        ? `yaml: line ${error.mark.line + 1}: ${error.reason}`
        : `yaml: ${error instanceof Error ? error.message : String(error)}`;
    throw new ArgoError('YAML_INVALID', reason, { cause: error });
  }
}

/** Parses the first YAML document of a text. JSON input is accepted too. An empty text gives `null`. */
export function parseYaml(text: string): unknown {
  if (/^\s*[{[]/.test(text)) {
    try {
      return parseJson(text);
    } catch {
      // Flow-style YAML looks like JSON but is not.
    }
  }
  return load(text)[0] ?? null;
}

const DOCUMENT_SEPARATOR = /^---(?=\s|$).*$/m;

/** Splits a multi-document stream at `---` lines, without parsing the documents. */
export function splitYaml(text: string): string[] {
  if (!text.includes('---')) return text.trim() === '' ? [] : [text];
  return text.split(new RegExp(DOCUMENT_SEPARATOR, 'gm')).filter((part) => part.trim() !== '');
}

/** Parses every document of a multi-document YAML or concatenated-JSON stream. Empty documents are left out. */
export function parseYamlDocuments(text: string): unknown[] {
  if (/^\s*\{/.test(text)) {
    const parsed = parseJsonStream(text);
    if (parsed) return parsed;
  }
  return load(text).filter((document) => document !== null && document !== undefined);
}

function parseJsonStream(text: string): unknown[] | undefined {
  try {
    return [parseJson(text)];
  } catch {
    // Several objects one after another: find the end of each one.
  }
  const documents: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      if (depth++ === 0) start = i;
    } else if ((char === '}' || char === ']') && --depth === 0) {
      try {
        documents.push(parseJson(text.slice(start, i + 1)));
      } catch {
        return undefined;
      }
    } else if (depth === 0 && !/[\s,]/.test(char!)) return undefined;
  }
  return depth === 0 ? documents : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Output

const LETTER = /\p{L}/u;
const isDigitChar = (char: string | undefined): boolean => char !== undefined && char >= '0' && char <= '9';

/** Key order of go-yaml v2: numbers inside keys compare by value and sort before letters. */
export function compareYamlKeys(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    const xLetter = LETTER.test(x);
    const yLetter = LETTER.test(y);
    if (xLetter && yLetter) return x.codePointAt(0)! - y.codePointAt(0)!;
    if (xLetter || yLetter) return yLetter ? -1 : 1;
    let xNumber = 0;
    let yNumber = 0;
    if (x === '0' || y === '0') {
      for (let j = i - 1; j >= 0 && isDigitChar(a[j]); j--) {
        if (a[j] !== '0') {
          xNumber = 1;
          yNumber = 1;
          break;
        }
      }
    }
    let xEnd = i;
    let yEnd = i;
    for (; isDigitChar(a[xEnd]); xEnd++) xNumber = xNumber * 10 + Number(a[xEnd]);
    for (; isDigitChar(b[yEnd]); yEnd++) yNumber = yNumber * 10 + Number(b[yEnd]);
    // Go adds the digits up in an int64, which wraps around.
    if (xEnd - i > 15 || yEnd - i > 15) {
      const wrap = (chars: string[], end: number): bigint =>
        BigInt.asIntN(64, BigInt(chars.slice(i, end).join('') || '0'));
      const order = wrap(a, xEnd) - wrap(b, yEnd);
      if (order !== 0n) return order < 0n ? -1 : 1;
    } else if (xNumber !== yNumber) return xNumber - yNumber;
    if (xEnd !== yEnd) return xEnd - yEnd;
    return x.codePointAt(0)! - y.codePointAt(0)!;
  }
  return a.length - b.length;
}

const SIMPLE = /^[A-Za-z_/][A-Za-z0-9_./-]*$/;
const SPECIAL = /[^\n\x20-\x7e\u00a0-\ud7ff\ue000-\ufefe\uff00-\ufffd]/;
const BREAK = /[\n\r\u0085\u2028\u2029]/;

type Style = 'plain' | 'single' | 'double' | 'literal';

function chooseStyle(text: string, isKey: boolean): Style {
  if (text === '') return 'double';
  if (SIMPLE.test(text) && text.length > 5) return 'plain';
  const special = SPECIAL.test(text) || / [\n\r\u0085\u2028\u2029]/.test(text);
  if (text.includes('\n')) {
    return special || text.endsWith(' ') ? 'double' : 'literal';
  }
  if (resolvePlain(text) !== NO_MATCH || (isKey && text === '<<') || BASE60.test(text)) return 'double';
  if (special || BREAK.test(text)) return 'double';
  const indicator =
    /^(?:---|\.\.\.)/.test(text) ||
    /^[#,[\]{}&*!|>'"%@`]/.test(text) ||
    /^[?:-](?:\s|$)/.test(text) ||
    /:(?:\s|$)/.test(text) ||
    /\s#/.test(text);
  return indicator || text.startsWith(' ') || text.endsWith(' ') ? 'single' : 'plain';
}

const ESCAPES: Record<string, string> = {
  '\0': '\\0',
  '\x07': '\\a',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\v': '\\v',
  '\f': '\\f',
  '\r': '\\r',
  '\x1b': '\\e',
  '"': '\\"',
  '\\': '\\\\',
  '\u0085': '\\N',
  '\u00a0': '\\_',
  '\u2028': '\\L',
  '\u2029': '\\P',
};

function escapeChar(char: string): string {
  const known = ESCAPES[char];
  if (known !== undefined) return known;
  const code = char.codePointAt(0)!;
  const hex = code.toString(16).toUpperCase();
  if (code <= 0xff) return `\\x${hex.padStart(2, '0')}`;
  return code <= 0xffff ? `\\u${hex.padStart(4, '0')}` : `\\U${hex.padStart(8, '0')}`;
}

const LINE_WIDTH = 80;

/** Writes a one-line scalar, folding it at spaces once a line is longer than 80 columns, as go-yaml does. */
function fold(text: string, style: Exclude<Style, 'literal'>, indent: string, column: number): string {
  const quote = style === 'plain' ? '' : style === 'single' ? "'" : '"';
  const canFold = column + text.length > LINE_WIDTH && text.includes(' ');
  if (!canFold && style === 'plain') return text;
  if (!canFold && style === 'single') return `'${text.replaceAll("'", "''")}'`;
  let out = quote;
  let position = column + quote.length;
  let afterSpace = false;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    if (char === ' ') {
      const inside = style === 'plain' || (i > 0 && i < chars.length - 1);
      if (!afterSpace && position > LINE_WIDTH && inside && (style === 'double' || chars[i + 1] !== ' ')) {
        out += `\n${indent}`;
        position = indent.length;
        if (style === 'double' && chars[i + 1] === ' ') {
          out += '\\';
          position++;
        }
      } else {
        out += char;
        position++;
      }
      afterSpace = true;
      continue;
    }
    let written = char;
    if (style === 'single' && char === "'") written = "''";
    else if (
      style === 'double' &&
      (char === '"' || char === '\\' || SPECIAL.test(char) || BREAK.test(char))
    ) {
      written = escapeChar(char);
    }
    out += written;
    position += written === char ? 1 : written.length;
    afterSpace = false;
  }
  return out + quote;
}

function literal(text: string, indent: string): string {
  let header = '|';
  if (/^[ \n\r\u0085\u2028\u2029]/.test(text)) header += '2';
  if (!BREAK.test(text.at(-1)!)) header += '-';
  else if (text.length === 1 || BREAK.test(text.at(-2)!)) header += '+';
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return `${header}\n${body
    .split('\n')
    .map((line) => (line === '' ? '' : indent + line))
    .join('\n')}`;
}

/** `column` is where the scalar starts; a simple key passes `undefined` and is never folded. */
function scalar(value: unknown, indent: string, column?: number): string {
  switch (typeof value) {
    case 'string': {
      const style = chooseStyle(value, column === undefined);
      return style === 'literal' ? literal(value, indent) : fold(value, style, indent, column ?? -Infinity);
    }
    case 'number':
      return formatGoFloat(value);
    case 'bigint':
      return value.toString();
    case 'boolean':
      return String(value);
    default:
      return 'null';
  }
}

/** Integers print in full; other floats print like Go's `strconv.FormatFloat(v, 'g', -1, 64)` (or 32 bits). */
function formatGoFloat(value: number, single = false): string {
  if (Number.isNaN(value)) return '.nan';
  if (!Number.isFinite(value)) return value > 0 ? '.inf' : '-.inf';
  if (Object.is(value, -0)) return '-0';
  if (!single && Number.isInteger(value) && Math.abs(value) < 2 ** 63) return BigInt(value).toString();
  const [mantissa, exponentText] = (single ? shortestSingle(value) : value.toExponential()).split('e') as [
    string,
    string,
  ];
  const exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 6) {
    return String(Number(`${mantissa}e${exponent}`));
  }
  const digits = String(Math.abs(exponent)).padStart(2, '0');
  return `${mantissa}e${exponent < 0 ? '-' : '+'}${digits}`;
}

/** The shortest digits that identify `value` as a 32-bit float, which is how go-yaml prints float map keys. */
function shortestSingle(value: number): string {
  const target = Math.fround(value);
  for (let digits = 0; digits < 9; digits++) {
    const text = value.toExponential(digits);
    if (Math.fround(Number(text)) === target) return text;
  }
  return value.toExponential();
}

/** Serialises a value like `sigs.k8s.io/yaml.Marshal`: sorted keys, two-space indentation, a final newline. */
export function stringifyYaml(value: unknown): string {
  const lines: string[] = [];
  writeNode(value, '', '', lines);
  return `${lines.join('\n')}\n`;
}

/** Joins several documents with `---`, as `argocd app manifests` prints them. */
export function stringifyYamlDocuments(values: readonly unknown[]): string {
  return values.map((value) => stringifyYaml(value)).join('---\n');
}

/**
 * Writes `value` after `lead`, the text already on the current line. After `-` or a lone `:` a collection starts on
 * that same line; after `key:` it starts on the next one.
 */
function writeNode(value: unknown, lead: string, indent: string, lines: string[], inline = false): void {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(join(lead, '[]'));
      return;
    }
    if (lead !== '' && !inline) lines.push(lead);
    value.forEach((item, index) => {
      writeNode(item, inline && index === 0 ? `${lead} -` : `${indent}-`, `${indent}  `, lines, true);
    });
    return;
  }
  if (isObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined);
    if (keys.length === 0) {
      lines.push(join(lead, '{}'));
      return;
    }
    keys.sort(compareYamlKeys);
    if (lead !== '' && !inline) lines.push(lead);
    keys.forEach((key, index) => {
      const item = value[key];
      const start = inline && index === 0 ? `${lead} ` : indent;
      if ((key.length > 32 && Buffer.byteLength(key) > 128) || BREAK.test(key)) {
        lines.push(`${start}? ${scalar(key, `${indent}  `, start.length + 2)}`);
        writeNode(item, `${indent}:`, `${indent}  `, lines, true);
        return;
      }
      // A sequence inside a mapping is not indented further.
      writeNode(item, `${start + scalar(key, '')}:`, Array.isArray(item) ? indent : `${indent}  `, lines);
    });
    return;
  }
  lines.push(join(lead, scalar(value, indent === '' ? '  ' : indent, lead === '' ? 0 : lead.length + 1)));
}

const join = (lead: string, text: string): string => (lead === '' ? text : `${lead} ${text}`);
