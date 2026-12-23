/** Splits Jsonnet source text into tokens. */
import { JsonnetError } from './errors.ts';
import { type Charge, type SourceFile, Span } from './source.ts';
import { goQuoteRune } from './text.ts';

const KEYWORDS = [
  'assert',
  'else',
  'error',
  'false',
  'for',
  'function',
  'if',
  'import',
  'importstr',
  'importbin',
  'in',
  'local',
  'null',
  'self',
  'super',
  'tailstrict',
  'then',
  'true',
] as const;
type Keyword = (typeof KEYWORDS)[number];
type Symbol = '{' | '}' | '[' | ']' | ',' | '$' | '.' | '(' | ')' | ';';
type ContentKind =
  | 'IDENTIFIER'
  | 'NUMBER'
  | 'OPERATOR'
  | 'STRING_BLOCK'
  | 'STRING_DOUBLE'
  | 'STRING_SINGLE'
  | 'VERBATIM_STRING_DOUBLE'
  | 'VERBATIM_STRING_SINGLE';

export type TokenKind = Symbol | Keyword | ContentKind | 'end of file';

export interface Token {
  readonly kind: TokenKind;
  /** The text of an identifier, number, operator or string. Escapes in strings are not yet replaced. */
  readonly data: string;
  readonly begin: number;
  readonly end: number;
}

const KEYWORD_SET: ReadonlySet<string> = new Set(KEYWORDS);
const SYMBOLS: ReadonlySet<string> = new Set(['{', '}', '[', ']', ',', '.', '(', ')', ';']);

/** A token kind as it appears in error messages. */
export function describeKind(kind: TokenKind): string {
  return SYMBOLS.has(kind) || kind === '$' ? `"${kind}"` : kind;
}

/** A token as it appears in error messages. */
export function describeToken(token: Token): string {
  if (token.data === '') return describeKind(token.kind);
  return /^[A-Z_]+$/.test(token.kind) ? `(${token.kind}, "${token.data}")` : `"${token.data}"`;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentifierStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95;
}

const OPERATOR_CHARACTERS = '!$:~+-&|^=<>*/%';

/** All tokens of a file. The last one is `end of file`. */
export function lex(file: SourceFile, charge: Charge): Token[] {
  return new Lexer(file, charge).run();
}

class Lexer {
  private readonly file: SourceFile;
  private readonly text: string;
  private readonly charge: Charge;
  private readonly tokens: Token[] = [];
  private at = 0;
  /** End of a run of operator characters that has been cut into operators of one character. */
  private cutEnd = 0;

  constructor(file: SourceFile, charge: Charge) {
    this.file = file;
    this.charge = charge;
    this.text = file.text;
  }

  run(): Token[] {
    const { text } = this;
    for (;;) {
      this.skipWhitespace();
      if (this.at >= text.length) break;
      const code = text.charCodeAt(this.at);
      const character = text[this.at]!;
      if (isIdentifierStart(code)) this.identifier();
      else if (isDigit(code)) this.number();
      else if (SYMBOLS.has(character)) this.emit(character as Symbol, character, this.at, this.at + 1);
      else if (character === '"') this.quoted('STRING_DOUBLE', character);
      else if (character === "'") this.quoted('STRING_SINGLE', character);
      else if (character === '@') this.verbatim();
      else if (character === '#') this.skipLine();
      else if (OPERATOR_CHARACTERS.includes(character)) this.operator();
      else this.fail(`Could not lex the character ${goQuoteRune(this.character(this.at), true)}`, this.at);
    }
    this.emit('end of file', '', this.at, this.at);
    return this.tokens;
  }

  private emit(kind: TokenKind, data: string, begin: number, end: number): void {
    this.charge(1);
    this.tokens.push({ kind, data, begin, end });
    this.at = end;
  }

  private fail(reason: string, at: number): never {
    throw new JsonnetError('static', reason, { location: new Span(this.file, at, at) });
  }

  /** The complete character at an offset, or the empty string at the end of the text. */
  private character(at: number): string {
    const code = this.text.codePointAt(at);
    return code === undefined ? '' : String.fromCodePoint(code);
  }

  private skipWhitespace(): void {
    for (; this.at < this.text.length; this.at++) {
      const code = this.text.charCodeAt(this.at);
      if (code !== 32 && code !== 10 && code !== 9 && code !== 13) return;
    }
  }

  private skipLine(): void {
    const end = this.text.indexOf('\n', this.at);
    this.at = end === -1 ? this.text.length : end;
  }

  private identifier(): void {
    const begin = this.at;
    let end = begin + 1;
    while (end < this.text.length) {
      const code = this.text.charCodeAt(end);
      if (!isIdentifierStart(code) && !isDigit(code)) break;
      end++;
    }
    const name = this.text.slice(begin, end);
    this.emit(KEYWORD_SET.has(name) ? (name as Keyword) : 'IDENTIFIER', name, begin, end);
  }

  private digit(): boolean {
    return isDigit(this.text.charCodeAt(this.at));
  }

  private junk(where: string): never {
    this.fail(
      `Couldn't lex number, junk after ${where}: ${goQuoteRune(this.character(this.at), true)}`,
      this.at,
    );
  }

  /** Digits with single underscores between them. The current character is a digit. */
  private digits(): void {
    for (;;) {
      while (this.digit()) this.at++;
      if (this.text[this.at] !== '_') return;
      this.at++;
      if (!this.digit()) this.junk("'_'");
    }
  }

  private number(): void {
    const { text } = this;
    const begin = this.at;
    if (text[this.at] === '0') {
      this.at++;
      if (text[this.at] === '_') this.fail("Couldn't lex number, _ not allowed after leading 0", this.at);
    } else {
      this.digits();
    }
    if (text[this.at] === '.') {
      this.at++;
      if (!this.digit()) this.junk('decimal point');
      this.digits();
    }
    if (text[this.at] === 'e' || text[this.at] === 'E') {
      this.at++;
      if (text[this.at] === '+' || text[this.at] === '-') {
        this.at++;
        if (!this.digit()) this.junk('exponent sign');
      } else if (!this.digit()) {
        this.junk("'E'");
      }
      this.digits();
    }
    this.emit('NUMBER', text.slice(begin, this.at).replaceAll('_', ''), begin, this.at);
  }

  private quoted(kind: ContentKind, quote: string): void {
    const begin = this.at;
    for (let at = begin + 1; at < this.text.length; at++) {
      const character = this.text[at];
      if (character === quote) {
        this.emit(kind, this.text.slice(begin + 1, at), begin, at + 1);
        return;
      }
      if (character === '\\') at++;
    }
    this.fail('Unterminated String', begin);
  }

  private verbatim(): void {
    const begin = this.at;
    const quote = this.text[begin + 1];
    if (quote !== '"' && quote !== "'") {
      const code = this.text.codePointAt(begin + 1) ?? -1;
      this.fail(`Couldn't lex verbatim string, junk after '@': ${code}`, begin);
    }
    let at = begin + 2;
    for (;;) {
      at = this.text.indexOf(quote, at);
      if (at === -1) this.fail('Unterminated String', begin);
      if (this.text[at + 1] !== quote) break;
      at += 2;
    }
    const data = this.text.slice(begin + 2, at).replaceAll(quote + quote, quote);
    this.emit(quote === '"' ? 'VERBATIM_STRING_DOUBLE' : 'VERBATIM_STRING_SINGLE', data, begin, at + 1);
  }

  /** An operator, a comment that starts with a slash, or a text block. */
  private operator(): void {
    const { text } = this;
    const begin = this.at;
    if (text.startsWith('//', begin)) {
      this.skipLine();
      return;
    }
    if (text.startsWith('/*', begin)) {
      const end = text.indexOf('*/', begin + 2);
      if (end === -1) this.fail('Multi-line comment has no terminating */', begin);
      this.at = end + 2;
      return;
    }
    if (text.startsWith('|||', begin)) {
      this.textBlock();
      return;
    }
    let end = begin + 1;
    while (begin >= this.cutEnd && end < text.length && OPERATOR_CHARACTERS.includes(text[end]!)) {
      if (text[end] === '/' || text.startsWith('||', end)) break;
      end++;
    }
    // go-jsonnet cuts an operator that ends with a unary operator back to its first character, so `==-1` is
    // not `== -1` but starts with `=`.
    if ('+-~!$'.includes(text[end - 1]!)) {
      this.cutEnd = Math.max(this.cutEnd, end);
      end = begin + 1;
    }
    const data = text.slice(begin, end);
    this.emit(data === '$' ? '$' : 'OPERATOR', data, begin, end);
  }

  private textBlock(): void {
    const { text } = this;
    const begin = this.at;
    let at = begin + 3;
    const chomp = text[at] === '-';
    if (chomp) at++;
    while (text[at] === ' ' || text[at] === '\t' || text[at] === '\r') at++;
    if (text[at] !== '\n') this.fail('Text block requires new line after |||.', begin);
    at++;

    const contentStart = at;
    while (text[at] === '\n') at++;
    const content = [text.slice(contentStart, at)];
    const indentStart = at;
    while (text[at] === ' ' || text[at] === '\t') at++;
    const indent = text.slice(indentStart, at);
    if (indent === '') this.fail("Text block's first line must start with whitespace", begin);

    for (at = indentStart; text.startsWith(indent, at); ) {
      const lineStart = at + indent.length;
      at = text.indexOf('\n', lineStart);
      if (at === -1) this.fail('Unexpected EOF', begin);
      at++;
      while (text[at] === '\n') at++;
      content.push(text.slice(lineStart, at));
    }
    while (text[at] === ' ' || text[at] === '\t') at++;
    if (!text.startsWith('|||', at)) this.fail('Text block not terminated with |||', begin);
    const data = content.join('');
    this.emit('STRING_BLOCK', chomp ? data.slice(0, -1) : data, begin, at + 3);
  }
}
