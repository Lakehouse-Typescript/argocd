/** Lexer: a port of gopher-lua's scanner, including its line and column bookkeeping for error messages. */

import { chargeSteps } from './limits.ts';
import { toLuaString } from './value.ts';

const EOF = -1;

/** Token types. Single-character tokens use their character code. */
export const T = {
  EOF: 0,
  And: 257,
  Break: 258,
  Do: 259,
  Else: 260,
  ElseIf: 261,
  End: 262,
  False: 263,
  For: 264,
  Function: 265,
  If: 266,
  In: 267,
  Local: 268,
  Nil: 269,
  Not: 270,
  Or: 271,
  Return: 272,
  Repeat: 273,
  Then: 274,
  True: 275,
  Until: 276,
  While: 277,
  Goto: 278,
  Eqeq: 279,
  Neq: 280,
  Lte: 281,
  Gte: 282,
  Concat: 283,
  Dots: 284,
  DoubleColon: 285,
  Ident: 286,
  Number: 287,
  String: 288,
} as const;

const RESERVED = new Map<string, number>([
  ['and', T.And],
  ['break', T.Break],
  ['do', T.Do],
  ['else', T.Else],
  ['elseif', T.ElseIf],
  ['end', T.End],
  ['false', T.False],
  ['for', T.For],
  ['function', T.Function],
  ['if', T.If],
  ['in', T.In],
  ['local', T.Local],
  ['nil', T.Nil],
  ['not', T.Not],
  ['or', T.Or],
  ['return', T.Return],
  ['repeat', T.Repeat],
  ['then', T.Then],
  ['true', T.True],
  ['until', T.Until],
  ['while', T.While],
  ['goto', T.Goto],
]);

/** A syntax error. `message` has the text gopher-lua produces, including its trailing line break. */
export class LuaSyntaxError {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

const isDecimal = (ch: number): boolean => ch >= 48 && ch <= 57;
const isHexDigit = (ch: number): boolean => isDecimal(ch) || ((ch | 32) >= 97 && (ch | 32) <= 102 && ch > 0);
const isIdentStart = (ch: number): boolean => ch === 95 || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
const isBlank = (ch: number): boolean => ch === 9 || ch === 32;
const isNewline = (ch: number): boolean => ch === 10 || ch === 13;

const ESCAPES = new Map<number, string>([
  [97, '\x07'],
  [98, '\b'],
  [102, '\f'],
  [110, '\n'],
  [114, '\r'],
  [116, '\t'],
  [118, '\v'],
]);

/** Splits a script (a Lua string) into tokens. `type`, `text` and `tokenLine` describe the current token. */
export class Lexer {
  /** Type of the current token. */
  type: number = T.EOF;
  /** Text of the current token; the decoded content for strings. */
  text = '';
  /** Line where the current token starts. */
  tokenLine = 1;

  private readonly source: string;
  private readonly name: string;
  private at = 0;
  private line = 1;
  private column = 0;
  private longStringOpened = false;
  private badBracket = 0;

  constructor(source: string, name: string) {
    this.source = source;
    this.name = name;
  }

  /** Builds an error at the scanner's position, which is just after the current token. */
  error(message: string, near: string = this.text): LuaSyntaxError {
    if (this.line === EOF) {
      return new LuaSyntaxError(`${this.name} at EOF:   ${message}\n`);
    }
    return new LuaSyntaxError(
      `${this.name} line:${this.line}(column:${this.column}) near '${near}':   ${message}\n`,
    );
  }

  private peek(): number {
    return this.at < this.source.length ? this.source.charCodeAt(this.at) : EOF;
  }

  private newline(ch: number): void {
    this.line++;
    this.column = 0;
    const next = this.peek();
    if ((ch === 10 && next === 13) || (ch === 13 && next === 10)) {
      this.at++;
    }
  }

  private next(): number {
    const ch = this.peek();
    if (ch === EOF) {
      this.line = EOF;
      this.column = 0;
      return EOF;
    }
    this.at++;
    if (isNewline(ch)) {
      this.newline(ch);
      return 10;
    }
    this.column++;
    return ch;
  }

  /** Reads the next token. At the end of the input `type` becomes EOF and `text` keeps the last token's text. */
  advance(): void {
    chargeSteps(4);
    for (;;) {
      let ch = this.next();
      while (isBlank(ch) || isNewline(ch)) {
        ch = this.next();
      }
      this.tokenLine = this.line;
      if (ch === EOF) {
        this.type = T.EOF;
        return;
      }
      if (isIdentStart(ch)) {
        const start = this.at - 1;
        while (isIdentStart(this.peek()) || isDecimal(this.peek())) {
          this.at++;
          this.column++;
        }
        this.text = this.source.slice(start, this.at);
        this.type = RESERVED.get(this.text) ?? T.Ident;
        return;
      }
      if (isDecimal(ch)) {
        this.type = T.Number;
        this.text = this.scanNumber(ch);
        return;
      }
      if (ch === 45 && this.peek() === 45) {
        this.next();
        this.skipComment();
        continue;
      }
      this.scanSymbol(ch);
      return;
    }
  }

  private scanSymbol(ch: number): void {
    switch (ch) {
      case 34:
      case 39:
        this.type = T.String;
        this.text = this.scanString(ch);
        return;
      case 91:
        if (this.peek() === 91 || this.peek() === 61) {
          this.type = T.String;
          const text = this.scanLongString(this.next());
          if (text === undefined) {
            throw this.line === EOF && this.longStringOpened
              ? this.error('unterminated multiline string')
              : this.error('invalid multiline string', toLuaString(String.fromCharCode(this.badBracket)));
          }
          this.text = text;
          return;
        }
        break;
      case 61:
        if (this.pair(61, T.Eqeq, '==')) {
          return;
        }
        break;
      case 126:
        if (this.pair(61, T.Neq, '~=')) {
          return;
        }
        throw this.error("Invalid '~' token", '~');
      case 60:
        if (this.pair(61, T.Lte, '<=')) {
          return;
        }
        break;
      case 62:
        if (this.pair(61, T.Gte, '>=')) {
          return;
        }
        break;
      case 58:
        if (this.pair(58, T.DoubleColon, '::')) {
          return;
        }
        break;
      case 46:
        if (isDecimal(this.peek())) {
          this.type = T.Number;
          this.text = this.scanNumber(ch);
          return;
        }
        if (this.pair(46, T.Concat, '..')) {
          this.pair(46, T.Dots, '...');
          return;
        }
        // gopher-lua reports a lone dot with an empty token text.
        this.type = ch;
        this.text = '';
        return;
      default:
        if (!'+-*/%^#(){}];,'.includes(String.fromCharCode(ch))) {
          throw this.error('Invalid token', String.fromCharCode(ch));
        }
    }
    this.type = ch;
    this.text = String.fromCharCode(ch);
  }

  private pair(second: number, type: number, text: string): boolean {
    if (this.peek() !== second) {
      return false;
    }
    this.next();
    this.type = type;
    this.text = text;
    return true;
  }

  private skipComment(): void {
    let ch = 45;
    if (this.peek() === 91) {
      ch = this.next();
      if (this.peek() === 91 || this.peek() === 61) {
        if (this.scanLongString(this.next()) === undefined) {
          throw this.error('invalid multiline comment', '');
        }
        return;
      }
    }
    while (ch !== 10 && ch !== EOF) {
      ch = this.next();
    }
  }

  private digits(): string {
    const start = this.at;
    while (isDecimal(this.peek())) {
      this.at++;
      this.column++;
    }
    return this.source.slice(start, this.at);
  }

  private scanNumber(first: number): string {
    let ch = first;
    if (ch === 48) {
      if ((this.peek() | 32) === 120 && this.peek() > 0) {
        let text = `0${String.fromCharCode(this.next())}`;
        const start = this.at;
        while (isHexDigit(this.peek())) {
          this.next();
        }
        if (this.at === start) {
          throw this.error('illegal hexadecimal number', text);
        }
        text += this.source.slice(start, this.at);
        return text;
      }
      if (isDecimal(this.peek())) {
        ch = this.next();
      }
    }
    let text = String.fromCharCode(ch) + this.digits();
    if (this.peek() === 46) {
      this.next();
      text += `.${this.digits()}`;
    }
    if ((this.peek() | 32) === 101 && this.peek() > 0) {
      text += String.fromCharCode(this.next());
      if (this.peek() === 45 || this.peek() === 43) {
        text += String.fromCharCode(this.next());
      }
      // The first exponent character is taken as is; a wrong one makes the literal NaN, as in gopher-lua.
      text += String.fromCharCode(this.next() & 0xff) + this.digits();
    }
    return text;
  }

  private scanString(quote: number): string {
    const parts: string[] = [];
    let start = this.at;
    let end = this.at;
    let ch = this.next();
    while (ch !== quote) {
      if (ch === 10 || ch === EOF) {
        throw this.error('unterminated string', parts.join('') + this.source.slice(start, end));
      }
      if (ch === 92) {
        parts.push(this.source.slice(start, this.at - 1), this.scanEscape());
        start = this.at;
      }
      end = this.at;
      ch = this.next();
    }
    parts.push(this.source.slice(start, end));
    return parts.join('');
  }

  private scanEscape(): string {
    const ch = this.next();
    if (isDecimal(ch)) {
      let digits = String.fromCharCode(ch);
      for (let i = 0; i < 2 && isDecimal(this.peek()); i++) {
        digits += String.fromCharCode(this.next());
      }
      return String.fromCharCode(Number(digits) & 0xff);
    }
    return ESCAPES.get(ch) ?? String.fromCharCode(ch & 0xff);
  }

  /**
   * Scans `=*[ ... ]=*]` after the opening bracket; `first` is the character after it. Returns undefined when the
   * opening or the closing bracket is missing.
   */
  private scanLongString(first: number): string | undefined {
    let level = 0;
    let ch = first;
    while (ch === 61) {
      level++;
      ch = this.next();
    }
    this.longStringOpened = ch === 91;
    if (!this.longStringOpened) {
      this.badBracket = ch;
      return undefined;
    }
    ch = this.next();
    if (ch === 10) {
      ch = this.next();
    }
    const parts: string[] = [];
    for (;;) {
      if (ch === EOF) {
        return undefined;
      }
      if (ch === 93) {
        let count = 0;
        ch = this.next();
        while (ch === 61) {
          count++;
          ch = this.next();
        }
        if (count === level && ch === 93) {
          return parts.join('');
        }
        parts.push(']', '='.repeat(count));
        continue;
      }
      parts.push(String.fromCharCode(ch));
      ch = this.next();
    }
  }
}
