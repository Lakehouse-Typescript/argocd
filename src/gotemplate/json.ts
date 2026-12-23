/** Go's `encoding/json` for template values. */

import type { Budget } from './context.ts';
import { formatFloat, quoteRune } from './strconv.ts';
import { canonical } from './text.ts';
import {
  ANY,
  GoComplex,
  GoError,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoSlice,
  typeOf,
  type Value,
} from './values.ts';

/** How deeply arrays and objects may nest. Go allows 10,000; a JavaScript stack is smaller. */
const MAX_DEPTH = 1000;

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '\\"'],
  ['\\', '\\\\'],
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
]);

function escapeCharacter(char: string): string {
  return ESCAPES.get(char) ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

function encodeString(text: string, escapeHtml: boolean): string {
  const valid = canonical(text).replace(/[\uDC80-\uDCFF]/gu, '\uFFFD');
  const special = escapeHtml ? /["\\\x00-\x1f<>&\u2028\u2029]/g : /["\\\x00-\x1f\u2028\u2029]/g;
  return `"${valid.replace(special, escapeCharacter)}"`;
}

function encodeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new GoError(`json: unsupported value: ${formatFloat(value, 'g', -1)}`);
  const size = Math.abs(value);
  if (size === 0 || (size >= 1e-6 && size < 1e21)) return formatFloat(value, 'f', -1);
  // Go turns e-09 into e-9.
  return formatFloat(value, 'e', -1).replace(/e-0(\d)$/, 'e-$1');
}

/** How to write the JSON text. */
export interface EncodeOptions {
  /** Writes `<`, `>` and `&` as `\u003c` and so on. */
  readonly escapeHtml: boolean;
  /** Indents by two spaces. */
  readonly pretty?: boolean;
}

/** `json.Marshal`, `json.MarshalIndent` and the encoder without HTML escaping. Throws a {@link GoError}. */
export function encodeJson(value: Value, options: EncodeOptions, budget: Budget): string {
  const parts: string[] = [];
  let length = 0;
  const active = new Set<Value>();
  const write = (text: string): void => {
    length += text.length;
    if (length > budget.limits.maxOutputLength) budget.text(length);
    parts.push(text);
  };

  const list = (
    open: string,
    close: string,
    count: number,
    indent: string,
    item: (i: number, indent: string) => void,
  ) => {
    write(open);
    const inner = `${indent}  `;
    for (let i = 0; i < count; i++) {
      if (i > 0) write(',');
      if (options.pretty) write(`\n${inner}`);
      item(i, inner);
    }
    if (options.pretty && count > 0) write(`\n${indent}`);
    write(close);
  };

  const encode = (item: Value, indent: string): void => {
    budget.spend(1);
    if (item === null || item instanceof GoNil) {
      write('null');
    } else if (typeof item === 'string') {
      write(encodeString(item, options.escapeHtml));
    } else if (typeof item === 'boolean') {
      write(String(item));
    } else if (typeof item === 'number') {
      write(encodeNumber(item));
    } else if (item instanceof GoInt) {
      write(String(item.value));
    } else if (item instanceof GoComplex || item instanceof GoFunction) {
      throw new GoError(`json: unsupported type: ${typeOf(item)}`);
    } else if (item instanceof GoMap || item instanceof GoSlice) {
      if (item.isNil) {
        write('null');
        return;
      }
      if (active.has(item) || active.size >= MAX_DEPTH) {
        throw new GoError(`json: unsupported value: encountered a cycle via ${item.type}`);
      }
      active.add(item);
      if (item instanceof GoMap) {
        const keys = item.keys();
        list('{', '}', keys.length, indent, (i, inner) => {
          write(encodeString(keys[i]!, options.escapeHtml) + (options.pretty ? ': ' : ':'));
          encode(item.get(keys[i]!)!, inner);
        });
      } else if (item.elem === 'uint8') {
        const bytes = item.toArray().map((byte) => Number((byte as GoInt).value));
        write(`"${Buffer.from(bytes).toString('base64')}"`);
      } else {
        list('[', ']', item.length, indent, (i, inner) => encode(item.at(i), inner));
      }
      active.delete(item);
    } else {
      encode(item.toJson(), indent);
    }
  };

  encode(value, '');
  budget.text(length);
  return parts.join('');
}

/** What {@link decodeJson} found. */
export interface Decoded {
  /** The value. A number that does not fit a float64 is 0 when there is a {@link rangeError}. */
  readonly value: Value;
  /** The message for the first number out of range. */
  readonly rangeError: string | undefined;
}

/** `json.Unmarshal` into an `interface {}`. Throws a {@link GoError} for a syntax error. */
export function decodeJson(text: string, budget: Budget): Decoded {
  budget.text(text.length);
  const decoder = new Decoder(text, budget);
  const value = decoder.document();
  return { value, rangeError: decoder.rangeError };
}

class Decoder {
  readonly #text: string;
  readonly #budget: Budget;
  #pos = 0;
  readonly #path: string[] = [];
  rangeError: string | undefined;

  constructor(text: string, budget: Budget) {
    this.#text = text;
    this.#budget = budget;
  }

  document(): Value {
    const value = this.#value();
    this.#skipSpace();
    if (this.#pos < this.#text.length) this.#unexpected('after top-level value');
    return value;
  }

  #skipSpace(): void {
    while (' \t\r\n'.includes(this.#text[this.#pos] ?? 'x')) this.#pos++;
  }

  /** Reports the current character, or the end of the text. */
  #unexpected(where: string): never {
    const code = this.#text.codePointAt(this.#pos);
    if (code === undefined) throw new GoError('unexpected end of JSON input');
    throw new GoError(`invalid character ${describeCharacter(code)} ${where}`);
  }

  #value(): Value {
    this.#budget.spend(1);
    this.#skipSpace();
    switch (this.#text[this.#pos]) {
      case '{':
        return this.#object();
      case '[':
        return this.#array();
      case '"':
        return this.#string();
      case 't':
        return this.#literal('true', true);
      case 'f':
        return this.#literal('false', false);
      case 'n':
        return this.#literal('null', null);
      default:
        return this.#number();
    }
  }

  #literal(word: string, value: Value): Value {
    for (const char of word) {
      if (this.#text[this.#pos] !== char) this.#unexpected(`in literal ${word} (expecting '${char}')`);
      this.#pos++;
    }
    return value;
  }

  #number(): number {
    const start = this.#pos;
    const match = /-?(?:0|[1-9][0-9]*)?(?:(?<=[0-9])\.[0-9]*)?(?:(?<=[0-9])[eE][+-]?[0-9]*)?/y;
    match.lastIndex = start;
    const text = match.exec(this.#text)?.[0] ?? '';
    if (text === '') this.#unexpected('looking for beginning of value');
    this.#pos += text.length;
    if (!/[0-9]$/.test(text)) this.#unexpected('in numeric literal');
    const value = Number(text);
    if (Number.isFinite(value)) return value;
    if (this.rangeError === undefined) {
      const field = this.#path.join('.');
      const last = this.#path.at(-1);
      const into =
        last === undefined ? 'Go value' : `${/^[0-9]+$/.test(last) ? '' : 'Go struct field '}.${field}`;
      this.rangeError = `json: cannot unmarshal number ${text} into ${into} of type float64`;
    }
    return 0;
  }

  #string(): string {
    let out = '';
    this.#pos++;
    for (;;) {
      const plain = /[^"\\\x00-\x1f]*/y;
      plain.lastIndex = this.#pos;
      const run = plain.exec(this.#text)![0];
      out += run;
      this.#pos += run.length;
      const char = this.#text[this.#pos];
      if (char === '"') break;
      if (char !== '\\') this.#unexpected('in string');
      out += this.#escape();
    }
    this.#pos++;
    return out.replace(/\p{Cs}/gu, '\uFFFD');
  }

  #escape(): string {
    const kind = this.#text[this.#pos + 1];
    if (kind === undefined) throw new GoError('unexpected end of JSON input');
    if (kind === 'u') {
      const digits = this.#text.slice(this.#pos + 2, this.#pos + 6);
      if (/^[0-9a-fA-F]{4}$/.test(digits)) {
        this.#pos += 6;
        const unit = Number.parseInt(digits, 16);
        if (unit < 0xd800 || unit > 0xdfff) return String.fromCharCode(unit);
        const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.#text.slice(this.#pos, this.#pos + 6))?.[1];
        if (unit > 0xdbff || low === undefined) return '\uFFFD';
        this.#pos += 6;
        return String.fromCharCode(unit, Number.parseInt(low, 16));
      }
      if (/^[0-9a-fA-F]*$/.test(digits)) throw new GoError('unexpected end of JSON input');
      throw new GoError(`invalid escape sequence \`\\u${digits}\` in string`);
    }
    const at = '"\\/bfnrt'.indexOf(kind);
    if (at < 0)
      throw new GoError(
        `invalid escape sequence \`\\${String.fromCodePoint(this.#text.codePointAt(this.#pos + 1)!)}\` in string`,
      );
    this.#pos += 2;
    return '"\\/\b\f\n\r\t'[at]!;
  }

  #enter(): void {
    if (this.#path.length >= MAX_DEPTH) throw new GoError('exceeded max depth');
    this.#pos++;
    this.#skipSpace();
  }

  #array(): Value {
    const items: Value[] = [];
    this.#enter();
    while (this.#text[this.#pos] !== ']' || items.length > 0) {
      this.#path.push(String(items.length));
      items.push(this.#value());
      this.#path.pop();
      this.#skipSpace();
      if (this.#text[this.#pos] === ']') break;
      if (this.#text[this.#pos] !== ',') this.#unexpected('after array element');
      this.#pos++;
    }
    this.#pos++;
    return GoSlice.decoded(items);
  }

  #object(): Value {
    const map = new GoMap(ANY);
    this.#enter();
    while (this.#text[this.#pos] !== '}' || map.size > 0) {
      this.#skipSpace();
      if (this.#text[this.#pos] !== '"') this.#unexpected('looking for beginning of object key string');
      const key = this.#string();
      this.#skipSpace();
      if (this.#text[this.#pos] !== ':') this.#unexpected('after object key');
      this.#pos++;
      this.#path.push(key);
      map.set(key, this.#value());
      this.#path.pop();
      this.#skipSpace();
      if (this.#text[this.#pos] === '}') break;
      if (this.#text[this.#pos] !== ',') this.#unexpected('after object key:value pair');
      this.#pos++;
    }
    this.#pos++;
    return map;
  }
}

/** The character of a syntax error as `strconv.QuoteRune` prints it, or the raw byte. */
function describeCharacter(code: number): string {
  if (code >= 0xdc80 && code <= 0xdcff) return `'\\x${(code - 0xdc00).toString(16)}'`;
  return quoteRune(code);
}
