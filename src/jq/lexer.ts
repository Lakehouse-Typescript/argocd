/** Splits jq source text into tokens. */
import { JqError } from './errors.ts';
import { encodeJson } from './values.ts';

export type TokenType =
  | 'eof'
  | 'ident'
  | 'keyword'
  | 'moduleIdent'
  | 'variable'
  | 'moduleVariable'
  /** `.name` */
  | 'index'
  | 'number'
  /** `@base64` */
  | 'format'
  | 'string'
  | 'stringStart'
  | 'stringQuery'
  | 'stringEnd'
  /** An operator or a punctuation character. */
  | 'symbol'
  | 'invalid'
  | 'invalidEscape'
  | 'unterminated';

export interface Token {
  type: TokenType;
  /** The source text, as shown in error messages. */
  text: string;
  /** The meaning: the decoded string, or the name without its dot. */
  value: string;
}

const KEYWORDS = new Set(
  (
    'or and module import include def as label break null true false ' +
    'if then elif else end try catch reduce foreach'
  ).split(' '),
);

/** Operators of two and three characters, longest first. */
const OPERATORS = ['?//', '//=', '..', '|=', '+=', '-=', '*=', '/=', '//', '%=', '==', '!=', '>=', '<='];

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isIdentStart = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdentPart = (c: string): boolean => isIdentStart(c) || isDigit(c);
const isHex = (c: string): boolean => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');

export class Lexer {
  /** Set by the parser when it has read the `)` that ends an interpolation. */
  inString = false;
  private offset = 0;
  /** The last text a token had. gojq does not record the parts of an interpolated string as such. */
  private lastText = '';
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  /** Reads the next token. */
  next(): Token {
    const found = this.scan();
    if (found.type === 'stringStart' || found.type === 'stringQuery' || found.type === 'stringEnd') {
      return { ...found, text: this.lastText };
    }
    if (found.type !== 'symbol' || found.text.length > 1 || '=<>'.includes(found.text)) {
      this.lastText = found.text;
    }
    return found;
  }

  private scan(): Token {
    if (this.offset === this.source.length) return token('eof', '');
    if (this.inString) return this.scanString(this.offset);
    if (!this.skipSpace()) return token('eof', '');
    const start = this.offset;
    const c = this.peek();
    if (isIdentStart(c)) {
      const isModule = this.scanName();
      const text = this.source.slice(start, this.offset);
      return token(isModule ? 'moduleIdent' : KEYWORDS.has(text) ? 'keyword' : 'ident', text);
    }
    if (isDigit(c) || (c === '.' && isDigit(this.peek(1)))) return this.scanNumber();
    if (c === '"') {
      this.offset++;
      return this.scanString(start);
    }
    if (c === '.' && isIdentStart(this.peek(1))) {
      this.offset++;
      this.scanIdent();
      const text = this.source.slice(start, this.offset);
      return token('index', text, text.slice(1));
    }
    if (c === '$' && isIdentStart(this.peek(1))) {
      this.offset++;
      const isModule = this.scanName();
      return token(isModule ? 'moduleVariable' : 'variable', this.source.slice(start, this.offset));
    }
    if (c === '@' && isIdentPart(this.peek(1))) {
      this.offset++;
      this.scanIdent();
      return token('format', this.source.slice(start, this.offset));
    }
    const operator =
      OPERATORS.find((op) => this.source.startsWith(op, start)) ??
      String.fromCodePoint(this.source.codePointAt(start) as number);
    this.offset += operator.length;
    return token('symbol', operator);
  }

  /** True when the whole source is one number, as `tonumber` accepts it. */
  isNumber(): boolean {
    if (this.peek() === '+' || this.peek() === '-') this.offset++;
    const first = this.peek() === '.' ? this.peek(1) : this.peek();
    return isDigit(first) && this.scanNumber().type === 'number' && this.offset === this.source.length;
  }

  private peek(ahead = 0): string {
    return this.source[this.offset + ahead] ?? '\0';
  }

  /** Skips white space and comments; returns false at the end of the source. */
  private skipSpace(): boolean {
    for (; this.offset < this.source.length; this.offset++) {
      const c = this.peek();
      if (c === '#') {
        if (!this.skipComment()) return false;
      } else if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') {
        return true;
      }
    }
    return false;
  }

  /** Moves to the end of the line; an odd number of backslashes continues the comment on the next one. */
  private skipComment(): boolean {
    for (;;) {
      switch (this.peek()) {
        case '\0':
          return false;
        case '\n':
        case '\r':
          return true;
        case '\\':
          this.offset++;
          if (this.peek() === '\\' || this.peek() === '\n') {
            this.offset++;
          } else if (this.peek() === '\r') {
            this.offset++;
            if (this.peek() === '\n') this.offset++;
          }
          break;
        default:
          this.offset++;
      }
    }
  }

  private scanIdent(): void {
    while (isIdentPart(this.peek())) this.offset++;
  }

  /** Reads `name` or `module::name`; returns whether it has a module. */
  private scanName(): boolean {
    this.scanIdent();
    if (this.peek() !== ':' || this.peek(1) !== ':' || !isIdentStart(this.peek(2))) return false;
    this.offset += 2;
    this.scanIdent();
    return true;
  }

  private scanNumber(): Token {
    const start = this.offset;
    const digits = (): void => {
      while (isDigit(this.peek())) this.offset++;
    };
    const invalid = (length: number): Token => {
      this.offset += length;
      return token('invalid', this.source.slice(start, this.offset));
    };
    digits();
    if (this.peek() === '.') {
      this.offset++;
      digits();
      if (this.peek() === '.') return invalid(1);
    }
    if (this.peek() === 'e' || this.peek() === 'E') {
      this.offset++;
      if (this.peek() === '-' || this.peek() === '+') this.offset++;
      if (!isDigit(this.peek())) return invalid(isIdentStart(this.peek()) ? 1 : 0);
      digits();
    }
    if (isIdentStart(this.peek())) return invalid(1);
    return token('number', this.source.slice(start, this.offset));
  }

  /** Reads a string, or the next piece of an interpolated string. `start` is where its text begins. */
  private scanString(start: number): Token {
    const { source } = this;
    const from = this.offset;
    for (let i = from; i < source.length; i++) {
      if (source[i] === '"') {
        if (!this.inString) {
          this.offset = i + 1;
          return token('string', source.slice(start, i + 1), decodeString(source.slice(start + 1, i)));
        }
        if (i > from) {
          this.offset = i;
          return token('string', source.slice(start, i), decodeString(source.slice(start, i)));
        }
        this.inString = false;
        this.offset = i + 1;
        return token('stringEnd', '"');
      }
      if (source[i] !== '\\' || ++i >= source.length) continue;
      if (source[i] === '(') {
        if (!this.inString) {
          this.inString = true;
          return token('stringStart', '"');
        }
        if (i === from + 1) {
          this.offset = i + 1;
          this.inString = false;
          return token('stringQuery', '\\(');
        }
        this.offset = i - 1;
        return token('string', source.slice(start, i - 1), decodeString(source.slice(start, i - 1)));
      }
      if (source[i] === 'u') {
        for (let j = 1; j <= 4; j++) {
          if (!isHex(source[i + j] ?? '')) {
            this.offset = i + j;
            return token('invalidEscape', source.slice(i - 1, i + j));
          }
        }
        i += 4;
      } else if (!'"/\\bfnrt'.includes(source[i] as string)) {
        this.offset = i + 1;
        return token('invalidEscape', source.slice(i - 1, i + 1));
      }
    }
    this.offset = source.length;
    return token('unterminated', '');
  }
}

const token = (type: TokenType, text: string, value = text): Token => ({ type, text, value });

/** Decodes the escapes of a string literal. Control characters may appear as they are. */
function decodeString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  const escaped = raw.replace(/[\0-\x1f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return replaceLoneSurrogates(JSON.parse(`"${escaped}"`) as string);
}

/** Go strings are UTF-8 and cannot hold half a surrogate pair. */
export const replaceLoneSurrogates = (text: string): string =>
  text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');

/** The error for a token the grammar does not allow. */
export function unexpectedToken(found: Token): JqError {
  const describeToken = (): string => {
    switch (found.type) {
      case 'eof':
        return 'unexpected EOF';
      case 'invalid':
        return `invalid token ${encodeJson(found.text)}`;
      case 'invalidEscape':
        return `invalid escape sequence "${found.text}" in string literal`;
      case 'unterminated':
        return 'unterminated string literal';
      default:
        return `unexpected token ${encodeJson(found.text)}`;
    }
  };
  return new JqError('syntax', describeToken());
}
