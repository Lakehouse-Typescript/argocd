/** Splits an expression into tokens, the way expr-lang does. */
import { quote, quoteCharacter } from '../jq/go-strings.ts';
import { Failure } from './errors.ts';

export type TokenKind = 'Identifier' | 'Number' | 'String' | 'Bytes' | 'Operator' | 'Bracket' | 'EOF';

export interface Token {
  kind: TokenKind;
  /** The text; without quotes and escapes for strings. Each character of a `Bytes` token is one byte. */
  value: string;
  /** Offset into the source in code points. */
  at: number;
}

/** A token as errors show it. */
export function describeToken({ kind, value }: Token): string {
  if (value === '') return kind;
  return `${kind}(${quote(kind === 'Bytes' ? Buffer.from(value, 'latin1').toString() : value)})`;
}

const isAlphaNumeric = (c: string): boolean => /^[\p{L}\p{Nd}_$]$/u.test(c);
const isSpace = (c: string): boolean =>
  /^[\t-\r \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/.test(c);

/** True for names such as `not` that may follow a dot although they are operators. */
export const isValidIdentifier = (text: string): boolean => /^[\p{L}_$][\p{L}\p{Nd}_$]*$/u.test(text);

/** Operators that `not` may precede, as in `a not in b`. */
export const NEGATABLE: ReadonlySet<string> = new Set([
  'in',
  'matches',
  'contains',
  'startsWith',
  'endsWith',
]);
const WORD_OPERATORS = new Set([...NEGATABLE, 'or', 'and', 'let', 'if', 'else']);

/** The end of the source. No character is empty. */
const END = '';

const digitValue = (c: string): number => (/^[\da-f]$/i.test(c) ? Number.parseInt(c, 16) : 16);

/** Produces tokens one by one. A lexical error surfaces only when the parser gets to it. */
export class Lexer {
  private readonly source: readonly string[];
  private readonly queue: Token[] = [];
  private failure: Failure | undefined;
  private start = 0;
  private end = 0;
  /** Set when the last `next()` found the end of the source. */
  private isAtEnd = false;
  private isDone = false;

  constructor(source: string) {
    this.source = Array.from(source);
  }

  /** The next token, or `undefined` after the `EOF` token. Throws a {@link Failure}. */
  nextToken(): Token | undefined {
    while (!this.isDone && this.failure === undefined && this.queue.length === 0) this.scan();
    if (this.failure !== undefined) throw this.failure;
    return this.queue.shift();
  }

  private next(): string {
    const c = this.source[this.end];
    if (c === undefined) {
      this.isAtEnd = true;
      return END;
    }
    this.end++;
    return c;
  }

  private peek(): string {
    return this.source[this.end] ?? END;
  }

  private backup(): void {
    if (this.isAtEnd) this.isAtEnd = false;
    else if (this.end > 0) this.end--;
  }

  private word(): string {
    return this.source.slice(this.start, this.end).join('');
  }

  private emit(kind: TokenKind, value: string = this.word()): void {
    this.queue.push({ kind, value, at: this.start });
    this.start = this.end;
  }

  private accept(allowed: string): boolean {
    const c = this.peek();
    if (c === END || !allowed.includes(c)) return false;
    this.end++;
    return true;
  }

  private acceptRun(allowed: string): void {
    while (this.accept(allowed));
  }

  /** Records the first error at the last character read. */
  private fail(message: string): void {
    if (this.failure !== undefined) return;
    this.failure = new Failure('syntax', message, this.isAtEnd ? this.end : this.end - 1);
  }

  /** Reads one token, or skips white space or a comment. */
  private scan(): void {
    const c = this.next();
    if (c === END) {
      this.queue.push({ kind: 'EOF', value: '', at: Math.max(this.end - 1, 0) });
      this.isDone = true;
    } else if (isSpace(c)) {
      this.start = this.end;
    } else if (c === '"' || c === "'") {
      this.scanString(c);
      this.emitUnescaped('String', this.word());
    } else if (c === '`') {
      this.scanRawString();
    } else if ((c === 'b' || c === 'B') && (this.peek() === '"' || this.peek() === "'")) {
      this.scanString(this.next());
      this.emitUnescaped('Bytes', this.word().slice(1));
    } else if (c >= '0' && c <= '9') {
      this.backup();
      this.scanNumber();
    } else if (c === '.') {
      if (this.accept('0123456789')) {
        this.backup();
        this.scanNumber();
      } else {
        this.accept('.');
        this.emit('Operator');
      }
    } else if (c === '/') {
      this.scanSlash();
    } else if (c === '#') {
      this.accept('#');
      this.emit('Operator');
      while (isAlphaNumeric(this.peek())) this.end++;
      if (this.end > this.start) this.emit('Identifier');
    } else if (c === '?') {
      this.accept('.?');
      this.emit('Operator');
    } else if (c === '|' || c === ':') {
      this.accept(c);
      this.emit('Operator');
    } else if ('([{)]}'.includes(c)) {
      this.emit('Bracket');
    } else if (',;%+-^'.includes(c)) {
      this.emit('Operator');
    } else if ('&!=*<>'.includes(c)) {
      this.accept('&=*');
      this.emit('Operator');
    } else if (isAlphaNumeric(c)) {
      this.scanWord();
    } else {
      const code = (c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0');
      const quoted = quoteCharacter(c);
      const isPrintable = c === '\\' || quoted === `'${c}'`;
      this.fail(`unrecognized character: U+${code}${isPrintable ? ` '${c}'` : ''}`);
    }
  }

  private scanWord(): void {
    while (isAlphaNumeric(this.peek())) this.end++;
    const word = this.word();
    if (word === 'not') {
      this.emit('Operator');
      this.acceptRun(' ');
      this.start = this.end;
      while (isAlphaNumeric(this.peek())) this.end++;
      if (NEGATABLE.has(this.word())) this.emit('Operator');
      else this.end = this.start;
    } else {
      this.emit(WORD_OPERATORS.has(word) ? 'Operator' : 'Identifier');
    }
  }

  private scanSlash(): void {
    if (this.accept('/')) {
      for (let c = this.next(); c !== END && c !== '\n'; ) c = this.next();
      this.start = this.end;
    } else if (this.accept('*')) {
      for (;;) {
        const c = this.next();
        if (c === END) {
          this.fail('unclosed comment');
          return;
        }
        if (c === '*' && this.accept('/')) break;
      }
      this.start = this.end;
    } else {
      this.emit('Operator');
    }
  }

  private scanNumber(): void {
    let digits = '0123456789_';
    if (this.accept('0')) {
      if (this.accept('xX')) digits = '0123456789abcdefABCDEF_';
      else if (this.accept('oO')) digits = '01234567_';
      else if (this.accept('bB')) digits = '01_';
    }
    this.acceptRun(digits);
    const end = this.end;
    if (this.accept('.')) {
      if (this.peek() === '.') {
        // The range operator, as in `1..2`.
        this.end = end;
        this.emit('Number');
        return;
      }
      this.acceptRun(digits);
    }
    if (this.accept('eE')) {
      this.accept('+-');
      this.acceptRun(digits);
    }
    if (isAlphaNumeric(this.peek())) {
      this.end++;
      this.fail(`bad number syntax: ${quote(this.word())}`);
      return;
    }
    this.emit('Number');
  }

  private emitUnescaped(kind: 'String' | 'Bytes', quoted: string): void {
    if (this.failure !== undefined) return;
    const text = quoted.replaceAll('\r\n', '\n').replaceAll('\r', '\n').slice(1, -1);
    const value = replaceEscapes(text, kind === 'Bytes');
    if (value instanceof Failure) this.fail(value.message);
    else this.emit(kind, value);
  }

  /** Reads up to the closing quote and checks the shape of escape sequences. */
  private scanString(quoteMark: string): void {
    for (let c = this.next(); c !== quoteMark; ) {
      if (c === '\n' || c === END) {
        this.fail('literal not terminated');
        return;
      }
      c = c === '\\' ? this.scanEscape(quoteMark) : this.next();
    }
  }

  /** Reads an escape sequence after its backslash and returns the character after it. */
  private scanEscape(quoteMark: string): string {
    const c = this.next();
    if (c === quoteMark || (c !== END && 'abfnrtv\\'.includes(c))) return this.next();
    if (c >= '0' && c <= '7') return this.scanDigits(c, 8, 3);
    if (c === 'x') return this.scanDigits(this.next(), 16, 2);
    if (c === 'U') return this.scanDigits(this.next(), 16, 8);
    if (c === 'u' && this.peek() !== '{') return this.scanDigits(this.next(), 16, 4);
    if (c === 'u') {
      this.next();
      let digits = 0;
      while (this.peek() !== '}') {
        if (digitValue(this.peek()) >= 16 || digits >= 6) {
          this.fail('invalid char escape');
          return END;
        }
        this.next();
        digits++;
      }
      if (digits === 0) {
        this.fail('invalid char escape');
        return END;
      }
      this.next();
      return this.next();
    }
    this.fail('invalid char escape');
    return c;
  }

  private scanDigits(first: string, base: number, count: number): string {
    let c = first;
    let left = count;
    while (left > 0 && digitValue(c) < base) {
      c = this.next();
      left--;
    }
    if (left > 0) this.fail('invalid char escape');
    return c;
  }

  /** Reads a string in backticks. Only a doubled backtick has a special meaning. */
  private scanRawString(): void {
    for (;;) {
      const c = this.next();
      if (c === END) {
        this.fail('literal not terminated');
        return;
      }
      if (c !== '`') continue;
      if (this.peek() !== '`') break;
      this.end++;
    }
    this.emit('String', this.word().slice(1, -1).replaceAll('``', '`'));
  }
}

const SIMPLE_ESCAPES = new Map([
  ['a', '\x07'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
  ['\\', '\\'],
  ["'", "'"],
  ['"', '"'],
  ['`', '`'],
  ['?', '?'],
]);

const ESCAPE =
  /\\(?:u\{([\da-fA-F]*)\}|[xX]([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([0-3][0-7]{2})|([\s\S]?))/gu;

/** Replaces escape sequences. For byte strings the result has one character per byte. */
function replaceEscapes(text: string, isBytes: boolean): string | Failure {
  let failure: Failure | undefined;
  const fail = (what: string): string => {
    failure ??= new Failure('syntax', what);
    return '';
  };
  const bytesOf = (literal: string): string => (isBytes ? Buffer.from(literal).toString('latin1') : literal);
  let result = '';
  let position = 0;
  for (const match of text.matchAll(ESCAPE)) {
    result += bytesOf(text.slice(position, match.index));
    position = match.index + match[0].length;
    const [, braced, byte, short, long, octal, simple = ''] = match;
    const code = braced ?? byte ?? short ?? long;
    if (octal !== undefined) {
      result += String.fromCharCode(Number.parseInt(octal, 8));
    } else if (code !== undefined) {
      const value = Number.parseInt(code, 16);
      if (value > 0x10ffff || (isBytes && byte === undefined)) result += fail('unable to unescape string');
      else result += value >= 0xd800 && value <= 0xdfff ? '\ufffd' : String.fromCodePoint(value);
    } else {
      const isOctal = simple >= '0' && simple <= '3';
      result +=
        SIMPLE_ESCAPES.get(simple) ??
        fail(isOctal ? 'unable to unescape octal sequence in string' : 'unable to unescape string');
    }
  }
  result += bytesOf(text.slice(position));
  return failure ?? result;
}
