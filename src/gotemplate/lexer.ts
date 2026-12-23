/** Splits a template into tokens; follows `text/template/parse/lex.go`. */

import { quote } from './strconv.ts';
import { byteLength, isDigit, isLetter, isPrint } from './text.ts';

export type TokenKind =
  | 'error'
  | 'bool'
  | 'char'
  | 'char constant'
  | 'complex'
  | 'assign'
  | 'declare'
  | 'eof'
  | 'field'
  | 'identifier'
  | 'left delimiter'
  | 'left paren'
  | 'number'
  | 'pipe'
  | 'raw string'
  | 'right delimiter'
  | 'right paren'
  | 'space'
  | 'string'
  | 'text'
  | 'variable'
  | Keyword;

type Keyword =
  | 'block'
  | 'break'
  | 'continue'
  | 'dot'
  | 'define'
  | 'else'
  | 'end'
  | 'if'
  | 'nil'
  | 'range'
  | 'template'
  | 'with';

export interface Token {
  readonly kind: TokenKind;
  /** Index of the token in the text. */
  readonly pos: number;
  /** The source of the token; the message of an error. */
  readonly text: string;
  /** The line the token starts on, counted from 1. */
  readonly line: number;
}

const KEYWORDS: ReadonlyMap<string, Keyword> = new Map([
  ['.', 'dot'],
  ['block', 'block'],
  ['break', 'break'],
  ['continue', 'continue'],
  ['define', 'define'],
  ['else', 'else'],
  ['end', 'end'],
  ['if', 'if'],
  ['range', 'range'],
  ['nil', 'nil'],
  ['template', 'template'],
  ['with', 'with'],
]);

const KEYWORD_KINDS: ReadonlySet<TokenKind> = new Set(KEYWORDS.values());

const EOF = -1;

function isSpace(rune: number): boolean {
  return rune === 32 || rune === 9 || rune === 13 || rune === 10;
}

function isAlphaNumeric(rune: number): boolean {
  if (rune < 0x80) {
    return (
      (rune >= 97 && rune <= 122) || (rune >= 65 && rune <= 90) || (rune >= 48 && rune <= 57) || rune === 95
    );
  }
  return isLetter(rune) || isDigit(rune);
}

/** `%#U` of a character. */
function describeRune(rune: number): string {
  const isRawByte = rune >= 0xd800 && rune <= 0xdfff;
  const code = isRawByte ? 0xfffd : rune;
  const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  return code >= 0 && isPrint(code) ? `${name} '${String.fromCodePoint(code)}'` : name;
}

/** A token as error messages show it. */
export function describeToken(token: Token): string {
  if (token.kind === 'eof') return 'EOF';
  if (token.kind === 'error') return token.text;
  if (KEYWORD_KINDS.has(token.kind)) return `<${token.text}>`;
  if (byteLength(token.text) > 10) return `${quote([...token.text].slice(0, 10).join(''))}...`;
  return quote(token.text);
}

export class Lexer {
  readonly #text: string;
  readonly #left: string;
  readonly #right: string;
  readonly #breakIsKeyword: boolean;
  readonly #continueIsKeyword: boolean;
  #pos = 0;
  #start = 0;
  #line = 1;
  #countedTo = 0;
  #parens = 0;
  #inAction = false;
  #failed = false;

  constructor(text: string, left: string, right: string, isFunction: (name: string) => boolean) {
    this.#text = text;
    this.#left = left;
    this.#right = right;
    this.#breakIsKeyword = !isFunction('break');
    this.#continueIsKeyword = !isFunction('continue');
  }

  /** The next token. After an error or the end of the text it keeps returning `eof`. */
  next(): Token {
    if (this.#failed) return { kind: 'eof', pos: 0, text: 'EOF', line: this.#line };
    for (;;) {
      const token = this.#inAction ? this.#action() : this.#outside();
      if (token !== undefined) return token;
    }
  }

  #emit(kind: TokenKind): Token {
    const token = {
      kind,
      pos: this.#start,
      text: this.#text.slice(this.#start, this.#pos),
      line: this.#lineOf(),
    };
    this.#start = this.#pos;
    return token;
  }

  /** The line of the current start. Lines are counted lazily, so that skipping text costs nothing. */
  #lineOf(): number {
    for (let i = this.#countedTo; i < this.#start; i++) if (this.#text.charCodeAt(i) === 10) this.#line++;
    this.#countedTo = Math.max(this.#countedTo, this.#start);
    return this.#line;
  }

  #error(message: string): Token {
    const token: Token = { kind: 'error', pos: this.#start, text: message, line: this.#lineOf() };
    this.#failed = true;
    return token;
  }

  #peek(): number {
    return this.#text.codePointAt(this.#pos) ?? EOF;
  }

  #advance(): number {
    const rune = this.#peek();
    if (rune !== EOF) this.#pos += rune > 0xffff ? 2 : 1;
    return rune;
  }

  #skipSpaces(): void {
    while (isSpace(this.#peek())) this.#pos++;
    this.#start = this.#pos;
  }

  #hasLeftTrim(at: number): boolean {
    return this.#text[at] === '-' && isSpace(this.#text.charCodeAt(at + 1));
  }

  #hasRightTrim(at: number): boolean {
    return (
      isSpace(this.#text.charCodeAt(at)) &&
      this.#text[at + 1] === '-' &&
      this.#text.startsWith(this.#right, at + 2)
    );
  }

  #atRightDelimiter(): boolean {
    return this.#hasRightTrim(this.#pos) || this.#text.startsWith(this.#right, this.#pos);
  }

  #outside(): Token | undefined {
    const open = this.#text.indexOf(this.#left, this.#pos);
    if (open < 0) {
      this.#pos = this.#text.length;
      if (this.#pos > this.#start) return this.#emit('text');
      return { kind: 'eof', pos: this.#pos, text: 'EOF', line: this.#lineOf() };
    }
    if (open > this.#pos) {
      let end = open;
      if (this.#hasLeftTrim(open + this.#left.length)) {
        while (end > this.#start && isSpace(this.#text.charCodeAt(end - 1))) end--;
      }
      this.#pos = end;
      const text = end > this.#start ? this.#emit('text') : undefined;
      this.#pos = open;
      this.#start = open;
      if (text !== undefined) return text;
    }
    return this.#leftDelimiter();
  }

  #leftDelimiter(): Token | undefined {
    this.#pos += this.#left.length;
    const marker = this.#hasLeftTrim(this.#pos) ? 2 : 0;
    if (this.#text.startsWith('/*', this.#pos + marker)) {
      this.#pos += marker;
      this.#start = this.#pos;
      return this.#comment();
    }
    const token = this.#emit('left delimiter');
    this.#inAction = true;
    this.#pos += marker;
    this.#start = this.#pos;
    this.#parens = 0;
    return token;
  }

  #comment(): Token | undefined {
    const close = this.#text.indexOf('*/', this.#pos + 2);
    if (close < 0) return this.#error('unclosed comment');
    this.#pos = close + 2;
    const trim = this.#hasRightTrim(this.#pos);
    if (!trim && !this.#text.startsWith(this.#right, this.#pos)) {
      return this.#error('comment ends before closing delimiter');
    }
    this.#pos += (trim ? 2 : 0) + this.#right.length;
    this.#start = this.#pos;
    if (trim) this.#skipSpaces();
    return undefined;
  }

  #rightDelimiter(): Token {
    const trim = this.#hasRightTrim(this.#pos);
    if (trim) {
      this.#pos += 2;
      this.#start = this.#pos;
    }
    this.#pos += this.#right.length;
    const token = this.#emit('right delimiter');
    if (trim) this.#skipSpaces();
    this.#inAction = false;
    return token;
  }

  #action(): Token {
    if (this.#atRightDelimiter()) {
      return this.#parens === 0 ? this.#rightDelimiter() : this.#error('unclosed left paren');
    }
    const rune = this.#peek();
    if (rune === EOF) return this.#error('unclosed action');
    if (isSpace(rune)) return this.#space();
    this.#advance();
    const char = String.fromCodePoint(rune);
    switch (char) {
      case '=':
        return this.#emit('assign');
      case ':':
        return this.#advance() === 61 ? this.#emit('declare') : this.#error('expected :=');
      case '|':
        return this.#emit('pipe');
      case '"':
        return this.#quoted('"', 'string', 'unterminated quoted string');
      case "'":
        return this.#quoted("'", 'char constant', 'unterminated character constant');
      case '`': {
        const close = this.#text.indexOf('`', this.#pos);
        if (close < 0) return this.#error('unterminated raw quoted string');
        this.#pos = close + 1;
        return this.#emit('raw string');
      }
      case '$':
        return this.#word('variable', 'variable');
      case '.': {
        const next = this.#peek();
        if (next !== EOF && (next < 48 || next > 57)) return this.#word('field', 'dot');
        this.#pos--;
        return this.#number();
      }
      case '(':
        this.#parens++;
        return this.#emit('left paren');
      case ')':
        this.#parens--;
        return this.#parens < 0 ? this.#error('unexpected right paren') : this.#emit('right paren');
      default:
    }
    if (char === '+' || char === '-' || (rune >= 48 && rune <= 57)) {
      this.#pos--;
      return this.#number();
    }
    if (isAlphaNumeric(rune)) return this.#identifier();
    if (rune > 32 && rune < 127) return this.#emit('char');
    return this.#error(`unrecognized character in action: ${describeRune(rune)}`);
  }

  #space(): Token {
    const from = this.#pos;
    while (isSpace(this.#peek())) this.#pos++;
    if (this.#hasRightTrim(this.#pos - 1)) {
      this.#pos--;
      if (this.#pos === from) return this.#rightDelimiter();
    }
    return this.#emit('space');
  }

  #atTerminator(): boolean {
    const rune = this.#peek();
    if (rune === EOF || isSpace(rune) || (rune < 0x80 && '.,|:)('.includes(String.fromCharCode(rune))))
      return true;
    return this.#text.startsWith(this.#right, this.#pos);
  }

  /** The rest of a field or variable; `bare` is the kind when nothing follows the first character. */
  #word(kind: TokenKind, bare: TokenKind): Token {
    if (this.#atTerminator()) return this.#emit(bare);
    while (isAlphaNumeric(this.#peek())) this.#advance();
    if (!this.#atTerminator()) return this.#error(`bad character ${describeRune(this.#peek())}`);
    return this.#emit(kind);
  }

  #identifier(): Token {
    while (isAlphaNumeric(this.#peek())) this.#advance();
    if (!this.#atTerminator()) return this.#error(`bad character ${describeRune(this.#peek())}`);
    const word = this.#text.slice(this.#start, this.#pos);
    const keyword = KEYWORDS.get(word);
    if (keyword !== undefined) {
      const isName =
        (keyword === 'break' && !this.#breakIsKeyword) ||
        (keyword === 'continue' && !this.#continueIsKeyword);
      return this.#emit(isName ? 'identifier' : keyword);
    }
    return this.#emit(word === 'true' || word === 'false' ? 'bool' : 'identifier');
  }

  #quoted(quoteChar: string, kind: TokenKind, message: string): Token {
    for (;;) {
      let rune = this.#advance();
      if (rune === 92) {
        rune = this.#advance();
        if (rune !== EOF && rune !== 10) continue;
      }
      if (rune === EOF || rune === 10) return this.#error(message);
      if (rune === quoteChar.charCodeAt(0)) return this.#emit(kind);
    }
  }

  #accept(valid: string): boolean {
    const char = this.#text[this.#pos];
    if (char === undefined || !valid.includes(char)) return false;
    this.#pos++;
    return true;
  }

  #acceptRun(valid: string): void {
    while (this.#accept(valid));
  }

  #scanNumber(): boolean {
    this.#accept('+-');
    let digits = '0123456789_';
    let exponent = 'eE';
    if (this.#accept('0')) {
      if (this.#accept('xX')) {
        digits = '0123456789abcdefABCDEF_';
        exponent = 'pP';
      } else if (this.#accept('oO')) {
        digits = '01234567_';
        exponent = '';
      } else if (this.#accept('bB')) {
        digits = '01_';
        exponent = '';
      }
    }
    this.#acceptRun(digits);
    if (this.#accept('.')) this.#acceptRun(digits);
    if (this.#accept(exponent)) {
      this.#accept('+-');
      this.#acceptRun('0123456789_');
    }
    this.#accept('i');
    if (!isAlphaNumeric(this.#peek())) return true;
    this.#advance();
    return false;
  }

  #number(): Token {
    const bad = (): Token =>
      this.#error(`bad number syntax: ${quote(this.#text.slice(this.#start, this.#pos))}`);
    if (!this.#scanNumber()) return bad();
    const next = this.#text[this.#pos];
    if (next !== '+' && next !== '-') return this.#emit('number');
    return this.#scanNumber() && this.#text[this.#pos - 1] === 'i' ? this.#emit('complex') : bad();
  }
}
