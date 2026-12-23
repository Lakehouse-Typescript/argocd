/** Reads the text of scalars in all styles of YAML, like the second half of `scannerc.go` of go-yaml v2. */
import {
  BACKSLASH,
  COLON,
  DIGIT_0,
  DOUBLE_QUOTE,
  HASH,
  isBlank,
  isBlankOrEnd,
  isBreak,
  isDigit,
  isFlowIndicator,
  MINUS,
  NUL,
  PIPE,
  PLUS,
  SINGLE_QUOTE,
  SPACE,
  TAB,
} from './characters.ts';
import { Reader } from './reader.ts';

const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['0', '\0'],
  ['a', '\x07'],
  ['b', '\b'],
  ['t', '\t'],
  ['\t', '\t'],
  ['n', '\n'],
  ['v', '\v'],
  ['f', '\f'],
  ['r', '\r'],
  ['e', '\x1b'],
  [' ', ' '],
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
  ['N', '\x85'],
  ['_', '\xa0'],
  ['L', '\u2028'],
  ['P', '\u2029'],
]);
const CODE_LENGTHS: ReadonlyMap<string, number> = new Map([
  ['x', 2],
  ['u', 4],
  ['U', 8],
]);

/** Reads scalars. The position must be at their first character. */
export class ScalarReader extends Reader {
  /** Whether a line break follows the scalar without quotes that was read last. */
  protected isBeforeBreak = false;

  /** Reads a scalar without quotes. In a block, a line with less than `indent` spaces ends it. */
  protected readPlain(inFlow: boolean, indent: number): string {
    const { text } = this;
    let value = '';
    // The text from `start` to `end` belongs to the value but is not in it yet.
    let start = this.position;
    let end = start;
    // Set when the current position is on a later line than `end`.
    let firstBreak = '';
    let moreBreaks = '';
    for (;;) {
      this.need(4);
      if (this.isDocumentIndicator()) break;
      const from = this.position;
      let at = from;
      let c = text.charCodeAt(at);
      if (c === HASH) break;
      while (!isBlankOrEnd(c)) {
        if (c === COLON ? isBlankOrEnd(text.charCodeAt(at + 1)) : inFlow && isFlowIndicator(c)) break;
        c = text.charCodeAt(++at);
      }
      if (at > from) {
        if (firstBreak !== '') {
          value += text.slice(start, end) + foldBreaks(firstBreak, moreBreaks);
          start = from;
          firstBreak = moreBreaks = '';
        }
        end = at;
        this.position = at;
        this.need(2, from);
      }
      if (!isBlankOrEnd(c) || c === NUL) break;
      for (; ; c = this.code()) {
        if (isBlank(c)) {
          if (c === TAB && firstBreak !== '' && this.column() < indent) {
            throw this.error('found a tab character that violates indentation');
          }
          this.position++;
        } else if (isBreak(c)) {
          this.need(2);
          if (firstBreak === '') firstBreak = this.readBreak();
          else moreBreaks += this.readBreak();
        } else break;
        this.need(1);
      }
      if (!inFlow && this.column() < indent) break;
    }
    const rest = text.slice(start, end);
    this.isBeforeBreak = firstBreak !== '';
    return value === '' ? rest : value + rest;
  }

  /** Reads a scalar in single or double quotes. */
  protected readQuoted(quote: number): string {
    const { text } = this;
    this.position++;
    let value = '';
    // The text from `start` up to the current position belongs to the value but is not in it yet.
    let start = this.position;
    for (;;) {
      this.need(4);
      if (this.isDocumentIndicator()) throw this.error('found unexpected document indicator');
      if (this.code() === NUL) throw this.error('found unexpected end of stream');
      let isEscapedBreak = false;
      for (;;) {
        const from = this.position;
        let c = text.charCodeAt(from);
        while (!isBlankOrEnd(c) && c !== quote && c !== BACKSLASH) c = text.charCodeAt(++this.position);
        if (this.position > from) this.need(2, from);
        if (c === SINGLE_QUOTE && quote === SINGLE_QUOTE && this.code(1) === SINGLE_QUOTE) {
          value += text.slice(start, this.position + 1);
          this.position += 2;
          start = this.position;
        } else if (c === BACKSLASH && quote === DOUBLE_QUOTE) {
          value += text.slice(start, this.position);
          isEscapedBreak = isBreak(this.code(1));
          if (isEscapedBreak) {
            this.need(3);
            this.position++;
            this.readBreak();
          } else {
            value += this.readEscape();
          }
          start = this.position;
          if (isEscapedBreak) break;
        } else if (c === BACKSLASH) {
          this.position++;
        } else break;
        this.need(2);
      }
      this.need(1);
      if (this.code() === quote) break;

      const end = this.position;
      let firstBreak = '';
      let moreBreaks = '';
      for (let c = this.code(); ; c = this.code()) {
        if (isBlank(c)) this.position++;
        else if (isBreak(c)) {
          this.need(2);
          if (firstBreak === '' && !isEscapedBreak) firstBreak = this.readBreak();
          else moreBreaks += this.readBreak();
        } else break;
        this.need(1);
      }
      if (isEscapedBreak) {
        value += moreBreaks;
        start = this.position;
      } else if (firstBreak !== '') {
        value += text.slice(start, end) + foldBreaks(firstBreak, moreBreaks);
        start = this.position;
      }
    }
    const rest = text.slice(start, this.position);
    this.position++;
    return value === '' ? rest : value + rest;
  }

  /** Reads an escape sequence in a double-quoted scalar. */
  private readEscape(): string {
    const name = this.text.charAt(this.position + 1);
    const simple = SIMPLE_ESCAPES.get(name);
    const length = CODE_LENGTHS.get(name);
    if (simple === undefined && length === undefined) throw this.error('found unknown escape character');
    this.position += 2;
    if (length === undefined) return simple ?? '';
    this.need(length);
    const digits = this.text.slice(this.position, this.position + length);
    if (!/^[0-9a-fA-F]+$/.test(digits)) throw this.error('did not find expected hexdecimal number');
    const code = Number.parseInt(digits, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      throw this.error('found invalid Unicode character escape code');
    }
    this.position += length;
    return String.fromCodePoint(code);
  }

  /** Reads a `|` or `>` scalar in a block collection at the column `parentIndent`. */
  protected readBlockScalar(parentIndent: number): string {
    const { text } = this;
    const isLiteral = this.code() === PIPE;
    this.position++;
    const { chomping, increment } = this.readBlockHeader();
    if (!this.skipRestOfLine()) throw this.error('did not find expected comment or line break');

    let indent = increment === 0 ? 0 : Math.max(parentIndent, 0) + increment;
    let breaks = '';
    const readBreaks = (): void => {
      let maxColumn = 0;
      breaks = '';
      for (;;) {
        this.need(1);
        while ((indent === 0 || this.column() < indent) && this.code() === SPACE) {
          this.position++;
          this.need(1);
        }
        const column = this.column();
        if (column > maxColumn) maxColumn = column;
        if ((indent === 0 || column < indent) && this.code() === TAB) {
          throw this.error('found a tab character where an indentation space is expected');
        }
        if (!isBreak(this.code())) break;
        this.need(2);
        breaks += this.readBreak();
      }
      // Without an explicit indentation, the first line with text sets it.
      if (indent === 0) indent = Math.max(maxColumn, parentIndent + 1, 1);
    };
    readBreaks();
    this.need(1);

    let value = '';
    let lastBreak = '';
    let wasBlank = false;
    for (let c = this.code(); this.column() === indent && c !== NUL; c = this.code()) {
      const startsBlank = isBlank(c);
      // A folded scalar joins two lines unless one of them starts with a blank.
      if (!isLiteral && !wasBlank && !startsBlank && lastBreak === '\n')
        value += breaks === '' ? ' ' : breaks;
      else value += lastBreak + breaks;
      wasBlank = startsBlank;
      const from = this.position;
      let at = from;
      while (c !== NUL && !isBreak(c)) c = text.charCodeAt(++at);
      value += text.slice(from, at);
      this.position = at;
      this.need(1, from);
      this.need(2);
      lastBreak = this.readBreak();
      readBreaks();
    }
    if (chomping !== '-') value += lastBreak;
    if (chomping === '+') value += breaks;
    return value;
  }

  /** Reads what may follow `|` or `>`: how to treat the line breaks at the end, and the indentation. */
  private readBlockHeader(): { chomping: '' | '+' | '-'; increment: number } {
    let chomping: '' | '+' | '-' = '';
    let increment = 0;
    const readChomping = (): void => {
      this.need(1);
      const c = this.code();
      if (c !== PLUS && c !== MINUS) return;
      chomping = c === PLUS ? '+' : '-';
      this.position++;
    };
    const readIncrement = (): void => {
      this.need(1);
      const c = this.code();
      if (!isDigit(c)) return;
      if (c === DIGIT_0) throw this.error('found an indentation indicator equal to 0');
      increment = c - DIGIT_0;
      this.position++;
    };
    readChomping();
    readIncrement();
    if (chomping === '' && increment > 0) readChomping();
    return { chomping, increment };
  }
}

/** The text between two lines of a scalar: a single line break becomes a space, more lose the first one. */
function foldBreaks(first: string, more: string): string {
  if (first !== '\n') return first + more;
  return more === '' ? ' ' : more;
}
