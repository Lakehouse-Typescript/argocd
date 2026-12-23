/**
 * Writes `manifest.yaml` exactly like the encoder of go-yaml v3 with an indentation of two spaces.
 *
 * The rest of Argo CD uses go-yaml v2 (see `src/yaml`), whose output looks different. A hydrated file must have the
 * same bytes whichever implementation writes it, because every difference would become a commit.
 */
import { ArgoError, wrapError } from '../errors.ts';
import { isDigit, isLetter } from '../gotemplate/text.ts';
import { getString, isObject, type JsonObject, toExactNumber } from '../json/index.ts';
import { goSort } from '../kube/go-sort.ts';
import { formatYamlFloat, resolvePlain } from '../yaml/scalars.ts';
import { jsonError, jsonTypeError } from './json-error.ts';

const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);
/** Deepest nesting of objects and lists. */
const MAX_DEPTH = 1000;
/** Longest key, in bytes, that is written without a question mark. */
const LONGEST_KEY = 128;

/** A number that Go holds as `float64`, which prints differently from an integer. */
class Float {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }
}

/** Turns manifests, each a JSON object, into YAML documents. */
export function manifestsToYaml(manifests: readonly string[]): string {
  const writer = new Writer();
  for (const manifest of manifests) {
    let object: JsonObject;
    try {
      object = parseManifest(manifest);
    } catch (error) {
      throw wrapError('failed to unmarshal manifest', error);
    }
    writer.document(object);
  }
  return writer.text;
}

function parseManifest(text: string): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(text, readNumber);
  } catch (error) {
    throw jsonError(text, error);
  }
  if (value instanceof Float || (value !== null && !isObject(value))) {
    const plain = value instanceof Float ? value.value : value;
    throw jsonTypeError(plain, 'value of type map[string]interface {}');
  }
  if (value && getString(value, 'kind') !== '') return value;
  throw new ArgoError('INVALID_ARGUMENT', `Object 'Kind' is missing in '${text}'`);
}

/** Numbers are integers where Kubernetes reads them as such: without a fraction and within 64 bits. */
function readNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number') return value;
  const source = context?.source ?? String(value);
  if (/[.eE]/.test(source)) return new Float(value);
  if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
  const integer = BigInt(source);
  return integer < MIN_INT64 || integer > MAX_INT64 ? new Float(value) : toExactNumber(integer);
}

/** Text as Go reads it, which has no halves of characters. */
const wellFormed = (text: string): string => text.replace(/\p{Cs}/gu, '\ufffd');

const isAsciiLetter = (code: number): boolean => (code >= 97 && code <= 122) || (code >= 65 && code <= 90);

/** The order of keys: numbers inside of them by value, and letters after other characters unless a digit precedes. */
function isKeyLess(left: string, right: string): boolean {
  const length = Math.min(left.length, right.length);
  let same = 0;
  while (same < length && left.charCodeAt(same) === right.charCodeAt(same)) same++;
  if (same === length) return left.length < right.length;
  const [x, y] = [left.charCodeAt(same), right.charCodeAt(same)];
  return isAsciiLetter(x) && isAsciiLetter(y) ? x < y : isUnusualKeyLess(left, right);
}

function isUnusualKeyLess(left: string, right: string): boolean {
  const a = Array.from(wellFormed(left));
  const b = Array.from(wellFormed(right));
  const rune = (chars: string[], index: number): number => chars[index]?.codePointAt(0) ?? 0;
  const digitAt = (chars: string[], index: number): boolean =>
    index < chars.length && isDigit(rune(chars, index));
  let isAfterDigit = false;
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = rune(a, i);
    const y = rune(b, i);
    if (x === y) {
      isAfterDigit = isDigit(x);
      continue;
    }
    const isLeftLetter = isLetter(x);
    const isRightLetter = isLetter(y);
    if (isLeftLetter && isRightLetter) return x < y;
    if (isLeftLetter || isRightLetter) return isAfterDigit ? isLeftLetter : isRightLetter;
    let start = 0n;
    if (x === 48 || y === 48) {
      for (let j = i - 1; j >= 0 && digitAt(a, j); j--) {
        if (rune(a, j) === 48) continue;
        start = 1n;
        break;
      }
    }
    const numberAt = (chars: string[]): { value: bigint; end: number } => {
      let value = start;
      let end = i;
      // Go adds the digits up in an int64, which wraps around.
      for (; digitAt(chars, end); end++)
        value = BigInt.asIntN(64, value * 10n + BigInt(rune(chars, end) - 48));
      return { value, end };
    };
    const first = numberAt(a);
    const second = numberAt(b);
    if (first.value !== second.value) return first.value < second.value;
    if (first.end !== second.end) return first.end < second.end;
    return x < y;
  }
  return a.length < b.length;
}

/** Text without anything that needs a closer look. Shorter ones may be constants such as `true`. */
const SIMPLE = /^[A-Za-z_/][A-Za-z0-9_./-]{5,}$/;
/** Base 60 numbers are quoted for the sake of other parsers. */
const BASE60 = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;
const SPECIAL = /[^\t\n\x20-\x7e\u00a0-\ud7ff\ue000-\ufefe\uff00-\ufffd]/;
const BREAK = /[\n\r\u0085\u2028\u2029]/;
const SPACE_BEFORE_BREAK = / [\n\r\u0085\u2028\u2029]/;
const SPACE_AFTER_BREAK = /[\n\r\u0085\u2028\u2029] /;
const INDICATOR =
  /^(?:---|\.\.\.|[#,[\]{}&*!|>'"%@`]|[?:-](?:[ \t]|$))|:(?:[ \t]|$)|[ \t\n\r\u0085\u2028\u2029\0]#/;

type Style = 'plain' | 'single' | 'double' | 'literal';

function styleOf(text: string): Style {
  if (SIMPLE.test(text)) return 'plain';
  if (text === '') return 'double';
  const isSpecial = SPECIAL.test(text) || SPACE_BEFORE_BREAK.test(text);
  if (text.includes('\n')) return isSpecial || text.endsWith(' ') ? 'double' : 'literal';
  if (resolvePlain(text) !== undefined || BASE60.test(text)) return 'double';
  if (isSpecial || text.includes('\t') || SPACE_AFTER_BREAK.test(text)) return 'double';
  const isPlain = !/^ | $/.test(text) && !BREAK.test(text) && !INDICATOR.test(text);
  return isPlain ? 'plain' : 'single';
}

const ESCAPES = new Map([
  ['\0', '\\0'],
  ['\x07', '\\a'],
  ['\b', '\\b'],
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\v', '\\v'],
  ['\f', '\\f'],
  ['\r', '\\r'],
  ['\x1b', '\\e'],
  ['"', '\\"'],
  ['\\', '\\\\'],
  ['\u0085', '\\N'],
  ['\u00a0', '\\_'],
  ['\u2028', '\\L'],
  ['\u2029', '\\P'],
]);
const ESCAPED = /["\\\t\n\r\u0085\u2028\u2029]|[^\x20-\x7e\u00a0-\ud7ff\ue000-\ufefe\uff00-\ufffd]/gu;

function escapeChar(char: string): string {
  const known = ESCAPES.get(char);
  if (known !== undefined) return known;
  const code = char.codePointAt(0) ?? 0;
  const hex = code.toString(16).toUpperCase();
  if (code <= 0xff) return `\\x${hex.padStart(2, '0')}`;
  return code <= 0xffff ? `\\u${hex.padStart(4, '0')}` : `\\U${hex.padStart(8, '0')}`;
}

/** Go-yaml takes every character for a byte order mark when the text starts with one. */
const doubleQuoted = (text: string): string =>
  `"${text.replace(text.startsWith('\ufeff') ? /./gsu : ESCAPED, escapeChar)}"`;

/** Where the emitter stands, with the names and rules of `emitterc.go`. */
class Writer {
  text = '';
  #column = 0;
  /** True when the last character was a space that separates tokens. */
  #isSpace = true;
  /** True when only indentation has been written on the current line. */
  #isIndentation = true;

  document(value: JsonObject): void {
    if (this.text !== '') {
      this.#indicator('---', true, false);
      this.#indent(0);
    }
    this.#node(value, 0, 0);
    this.#indent(0);
  }

  #put(text: string): void {
    this.text += text;
    this.#column += text.length;
  }

  #break(char = '\n'): void {
    this.text += char;
    this.#column = 0;
    this.#isIndentation = true;
  }

  #indent(indent: number): void {
    if (!this.#isIndentation || this.#column > indent || (this.#column === indent && !this.#isSpace))
      this.#break();
    if (this.#column < indent) this.#put(' '.repeat(indent - this.#column));
    this.#isSpace = true;
  }

  #indicator(text: string, needsSpace: boolean, isIndentation: boolean): void {
    if (needsSpace && !this.#isSpace) this.#put(' ');
    this.#put(text);
    this.#isSpace = false;
    this.#isIndentation &&= isIndentation;
  }

  /** `indent` is that of the entries of a collection, and what the lines of a scalar are aligned to. */
  #node(value: unknown, indent: number, depth: number): void {
    if (depth > MAX_DEPTH) throw new ArgoError('INVALID_ARGUMENT', `exceeded max depth of ${MAX_DEPTH}`);
    if (Array.isArray(value)) this.#list(value, indent, depth);
    else if (isObject(value) && !(value instanceof Float)) this.#map(value, indent, depth);
    else if (typeof value === 'string') this.#string(value, indent);
    else this.#token(value instanceof Float ? formatYamlFloat(value.value) : String(value));
  }

  #list(items: readonly unknown[], indent: number, depth: number): void {
    if (items.length === 0) this.#token('[]');
    for (const item of items) {
      this.#indent(indent);
      this.#indicator('-', true, true);
      this.#node(item, indent + 2, depth + 1);
    }
  }

  #map(object: JsonObject, indent: number, depth: number): void {
    const keys = goSort(Object.keys(object), isKeyLess);
    if (keys.length === 0) this.#token('{}');
    for (const name of keys) {
      const isSimple =
        !BREAK.test(name) && (name.length <= LONGEST_KEY / 4 || Buffer.byteLength(name) <= LONGEST_KEY);
      this.#indent(indent);
      if (isSimple) {
        this.#string(name, indent + 2);
        this.#indicator(':', false, false);
      } else {
        this.#indicator('?', true, true);
        this.#string(name, indent + 2);
        this.#indent(indent);
        this.#indicator(':', true, true);
      }
      this.#node(object[name], indent + 2, depth + 1);
    }
  }

  /** Writes a word that is never quoted. */
  #token(text: string): void {
    this.#indicator(text, true, false);
  }

  #string(value: string, indent: number): void {
    const text = wellFormed(value);
    const style = styleOf(text);
    if (style === 'literal') this.#literal(text, indent);
    else if (style === 'single') this.#single(text, indent);
    else this.#token(style === 'plain' ? text : doubleQuoted(text));
  }

  #single(text: string, indent: number): void {
    this.#indicator("'", true, false);
    this.#isSpace = false;
    this.#lines(text.replaceAll("'", "''"), indent, false);
    this.#indicator("'", false, false);
  }

  #literal(text: string, indent: number): void {
    this.#indicator('|', true, false);
    const isBreakAt = (index: number): boolean => BREAK.test(text.at(index) ?? '');
    if (text.startsWith(' ') || isBreakAt(0)) this.#indicator('2', false, false);
    if (!isBreakAt(-1)) this.#indicator('-', false, false);
    else if (text.length === 1 || isBreakAt(-2)) this.#indicator('+', false, false);
    this.#break();
    this.#isSpace = true;
    this.#lines(text, indent, true);
  }

  /** Writes text with its line breaks; the lines are indented, the empty ones are not. */
  #lines(text: string, indent: number, isNewLine: boolean): void {
    let isAfterBreak = isNewLine;
    for (const part of text.split(/([\n\r\u0085\u2028\u2029])/)) {
      if (part === '') continue;
      if (BREAK.test(part)) {
        this.#break(part);
        isAfterBreak = true;
        continue;
      }
      if (isAfterBreak) this.#indent(indent);
      this.#put(part);
      this.#isIndentation = false;
      isAfterBreak = false;
    }
  }
}
