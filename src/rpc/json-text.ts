/** Reads JSON text as Go's `json.Decoder` does, keeping what a typed reader needs: number literals and repeated keys. */
import { ArgoError } from '../errors.ts';
import { quote, quoteRune } from '../gotemplate/strconv.ts';
import { byteSlice, isPrint, isSpace, RUNE_ERROR, toRunes } from '../gotemplate/text.ts';
import { MAX_JSON_DEPTH } from './codec.ts';

/** A JSON value in a text. */
export type JsonNode = { readonly start: number; readonly end: number } & (
  | { readonly kind: 'object'; readonly entries: readonly (readonly [key: string, value: JsonNode])[] }
  | { readonly kind: 'array'; readonly items: readonly JsonNode[] }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly literal: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'null' }
);

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
/** The error for an escape of `length` bytes at the start of a text. */
const invalidEscape = (text: string, length: number): ArgoError => {
  const sequence = byteSlice(text.slice(0, length), 0, length);
  const isPlain = toRunes(sequence).every((rune) => isPrint(rune) && !isSpace(rune) && rune !== RUNE_ERROR);
  const quoted = isPlain && !sequence.includes('`') ? `\`${sequence}\`` : quote(sequence);
  return invalid(`invalid escape sequence ${quoted} in string`);
};
const truncated = (): ArgoError => invalid('unexpected EOF');

/**
 * Reads the first JSON value of a text; the rest is ignored. `undefined` when the text is empty. Throws
 * INVALID_ARGUMENT with Go's message.
 */
export function readJsonText(text: string): JsonNode | undefined {
  const scanner = new Scanner(text);
  scanner.skipSpace();
  return scanner.isAtEnd ? undefined : scanner.value(0);
}

const PLAIN_TEXT = /[^"\\\x00-\x1f]*/y;
const NUMBER = /-?(?:0|[1-9][0-9]*)?(?:(?<=[0-9])\.[0-9]*)?(?:(?<=[0-9])[eE][+-]?[0-9]*)?/y;

class Scanner {
  readonly #text: string;
  #position = 0;

  constructor(text: string) {
    this.#text = text;
  }

  get isAtEnd(): boolean {
    return this.#position >= this.#text.length;
  }

  skipSpace(): void {
    for (; ; this.#position++) {
      const char = this.#text[this.#position];
      if (char !== ' ' && char !== '\n' && char !== '\t' && char !== '\r') return;
    }
  }

  #unexpected(where: string): never {
    const code = this.#text.codePointAt(this.#position);
    if (code === undefined) throw truncated();
    throw invalid(`invalid character ${quoteRune(code)} ${where}`);
  }

  value(depth: number): JsonNode {
    this.skipSpace();
    const start = this.#position;
    switch (this.#text[start]) {
      case '{':
        return this.#object(start, depth + 1);
      case '[':
        return this.#array(start, depth + 1);
      case '"':
        return { kind: 'string', value: this.#string(), start, end: this.#position };
      case 't':
        return { kind: 'bool', value: true, start, end: this.#literal('true') };
      case 'f':
        return { kind: 'bool', value: false, start, end: this.#literal('false') };
      case 'n':
        return { kind: 'null', start, end: this.#literal('null') };
      default:
        return { kind: 'number', literal: this.#number(start), start, end: this.#position };
    }
  }

  #literal(word: string): number {
    for (const char of word) {
      if (this.#text[this.#position] !== char) this.#unexpected(`in literal ${word} (expecting '${char}')`);
      this.#position++;
    }
    return this.#position;
  }

  #number(start: number): string {
    NUMBER.lastIndex = start;
    const literal = NUMBER.exec(this.#text)?.[0] ?? '';
    if (literal === '') this.#unexpected('looking for beginning of value');
    this.#position += literal.length;
    if (!/[0-9]$/.test(literal)) this.#unexpected('in numeric literal');
    return literal;
  }

  #string(): string {
    let value = '';
    this.#position++;
    for (;;) {
      PLAIN_TEXT.lastIndex = this.#position;
      const plain = PLAIN_TEXT.exec(this.#text)?.[0] ?? '';
      value += plain;
      this.#position += plain.length;
      const char = this.#text[this.#position];
      if (char === '"') break;
      if (char !== '\\') this.#unexpected('in string');
      value += this.#escape();
    }
    this.#position++;
    // Half of a surrogate pair is not a character.
    return value.replace(/\p{Cs}/gu, '\uFFFD');
  }

  #escape(): string {
    const at = this.#position + 1;
    const kind = this.#text[at];
    if (kind === undefined) throw truncated();
    if (kind === 'u') return this.#unicodeEscape(at + 1);
    const index = '"\\/bfnrt'.indexOf(kind);
    if (index < 0) throw invalidEscape(this.#text.slice(this.#position), 2);
    this.#position += 2;
    return '"\\/\b\f\n\r\t'[index] ?? '';
  }

  /** One half of a surrogate pair may come alone: then it becomes U+FFFD at the end of the string. */
  #unicodeEscape(at: number): string {
    const digits = this.#text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]*$/.test(digits)) throw invalidEscape(this.#text.slice(this.#position), 6);
    if (digits.length < 4) throw truncated();
    this.#position = at + 4;
    return String.fromCharCode(Number.parseInt(digits, 16));
  }

  #enter(depth: number): void {
    if (depth > MAX_JSON_DEPTH) throw invalid('exceeded max depth');
    this.#position++;
    this.skipSpace();
  }

  /** Reads the separator after an item and tells whether there is another item. */
  #hasNext(close: string, where: string): boolean {
    this.skipSpace();
    const char = this.#text[this.#position];
    if (char !== ',' && char !== close) this.#unexpected(where);
    this.#position++;
    return char === ',';
  }

  #array(start: number, depth: number): JsonNode {
    const items: JsonNode[] = [];
    this.#enter(depth);
    if (this.#text[this.#position] === ']') this.#position++;
    else {
      do items.push(this.value(depth));
      while (this.#hasNext(']', 'after array element'));
    }
    return { kind: 'array', items, start, end: this.#position };
  }

  #object(start: number, depth: number): JsonNode {
    const entries: [string, JsonNode][] = [];
    this.#enter(depth);
    if (this.#text[this.#position] === '}') this.#position++;
    else {
      do entries.push(this.#entry(depth));
      while (this.#hasNext('}', 'after object key:value pair'));
    }
    return { kind: 'object', entries, start, end: this.#position };
  }

  #entry(depth: number): [string, JsonNode] {
    this.skipSpace();
    if (this.#text[this.#position] !== '"') this.#unexpected('looking for beginning of object key string');
    const key = this.#string();
    this.skipSpace();
    if (this.#text[this.#position] !== ':') this.#unexpected('after object key');
    this.#position++;
    return [key, this.value(depth)];
  }
}
