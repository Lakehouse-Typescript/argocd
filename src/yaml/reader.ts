/** The input of the YAML scanner, like `readerc.go` of go-yaml v2. */
import { ArgoError } from '../errors.ts';
import {
  CR,
  DOT,
  HASH,
  isBlank,
  isBlankOrEnd,
  isBreak,
  isHighSurrogate,
  LF,
  MINUS,
  NUL,
} from './characters.ts';

/** go-yaml reads its input in pieces of so many bytes. */
const CHUNK_BYTES = 512;

/** More than the length of any string. A small integer is faster to compare with than infinity. */
const BEHIND_EVERY_TEXT = 2 ** 30 - 1;

/** Characters that are forbidden, take two UTF-16 units or are byte order marks. Finding none of them is fast. */
const RARE = /[^\t\n\r\x20-\x7e\x85\xa0-\ud7ff\ue000-\ufefe\uff00-\ufffd]/;
const FORBIDDEN = /[^\t\n\r\x20-\x7e\x85\xa0-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const BOM = 0xfeff;

/** Number of characters (code points) between two positions, of interest only up to `limit`. */
export function countCharacters(text: string, from: number, to: number, limit: number): number {
  let count = 0;
  for (let i = from; i < to && count <= limit; i++, count++) {
    if (isHighSurrogate(text.charCodeAt(i))) i++;
  }
  return count;
}

/** An error of this YAML module. `line` counts from 1; go-yaml leaves it out where it would be 0. */
export function yamlError(problem: string, line = 0): ArgoError {
  return new ArgoError('YAML_INVALID', `yaml: ${line > 0 ? `line ${line}: ` : ''}${problem}`);
}

/** Knows the current position in a text and reads the simplest parts of it. */
export class Reader {
  /** The input, with NUL characters at the end that save the checks for it. */
  protected readonly text: string;
  private readonly end: number;
  protected position = 0;
  protected line = 0;
  protected lineStart = 0;

  private readonly hasPairs: boolean;
  /** How many characters of two units the current line has up to `pairsEnd`. */
  private pairs = 0;
  private pairsEnd = 0;

  /** Where the next chunk starts. Behind the end when the text has nothing for which chunks matter. */
  private loaded = BEHIND_EVERY_TEXT;
  /** Where go-yaml's buffer started when it read the last chunk. */
  private bufferStart = 0;

  constructor(text: string) {
    this.text = `${text}\0\0\0\0`;
    this.end = text.length;
    if (text.charCodeAt(0) === BOM) this.position = this.lineStart = this.bufferStart = 1;
    const hasRare = RARE.test(text);
    this.hasPairs = hasRare && /[\ud800-\udbff]/.test(text);
    if (hasRare && (text.includes('\ufeff', 1) || FORBIDDEN.test(text))) this.loaded = 0;
  }

  /**
   * Makes sure that the next characters are read. go-yaml reads its input in chunks and complains about a forbidden
   * character when it reads the chunk, maybe long before it gets there, or never. Its byte order mark handling depends
   * on the chunks too. `from` is where a run of characters started that were each checked with the same count.
   */
  protected need(count: number, from = this.position): void {
    // A character has at most two UTF-16 units.
    if (this.position + 2 * count > this.loaded) this.load(count, from);
  }

  private load(count: number, from: number): void {
    const last = this.position;
    let at = from;
    while (at + 2 * count <= this.loaded) at++;
    for (; at <= last; at++) {
      while (countCharacters(this.text, at, this.loaded, count) < count) {
        this.bufferStart = at;
        // At the end, go-yaml adds one NUL for each attempt to read on.
        if (this.loaded >= this.end) {
          this.loaded++;
          break;
        }
        this.loaded = this.loadChunk();
      }
      if (isHighSurrogate(this.text.charCodeAt(at))) at++;
    }
  }

  /** Checks the next chunk and returns where it ends. */
  private loadChunk(): number {
    let end = this.loaded;
    for (let bytes = 0; end < this.end; ) {
      const code = this.text.codePointAt(end) ?? NUL;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (bytes > CHUNK_BYTES) break;
      end += code > 0xffff ? 2 : 1;
    }
    const [forbidden] = FORBIDDEN.exec(this.text.slice(this.loaded, end)) ?? [];
    if (forbidden === undefined) return end;
    const isSurrogate = forbidden >= '\ud800' && forbidden <= '\udfff';
    throw yamlError(isSurrogate ? 'invalid Unicode character' : 'control characters are not allowed');
  }

  protected error(problem: string): ArgoError {
    return yamlError(problem, this.line === 0 ? 0 : this.line + 1);
  }

  protected code(offset = 0): number {
    return this.text.charCodeAt(this.position + offset);
  }

  /** How many characters of the line come before the current position. */
  protected column(): number {
    const units = this.position - this.lineStart;
    return this.hasPairs ? units - this.countPairs() : units;
  }

  private countPairs(): number {
    if (this.pairsEnd < this.lineStart) {
      this.pairsEnd = this.lineStart;
      this.pairs = 0;
    }
    for (; this.pairsEnd < this.position; this.pairsEnd++) {
      if (isHighSurrogate(this.text.charCodeAt(this.pairsEnd))) this.pairs++;
    }
    return this.pairs;
  }

  /** Reads the characters that a sticky pattern matches. */
  protected readRun(pattern: RegExp): string {
    this.need(1);
    pattern.lastIndex = this.position;
    const run = pattern.exec(this.text)?.[0] ?? '';
    const from = this.position;
    this.position += run.length;
    this.need(1, from);
    return run;
  }

  protected skipBlanks(): void {
    this.need(1);
    while (isBlank(this.code())) {
      this.position++;
      this.need(1);
    }
  }

  /** Skips blanks, a comment and the line break. False when something else is there. */
  protected skipRestOfLine(): boolean {
    this.skipBlanks();
    if (this.code() === HASH) this.skipComment();
    const c = this.code();
    if (isBreak(c)) {
      this.need(2);
      this.readBreak();
    }
    return c === NUL || isBreak(c);
  }

  protected skipComment(): void {
    const from = this.position;
    let c = this.code();
    while (c !== NUL && !isBreak(c)) c = this.text.charCodeAt(++this.position);
    this.need(1, from);
  }

  /** Reads a line break, if there is one. Returns it as a newline, but keeps the Unicode separators. */
  protected readBreak(): string {
    const c = this.code();
    if (!isBreak(c)) return '';
    this.position += c === CR && this.code(1) === LF ? 2 : 1;
    this.line++;
    this.lineStart = this.position;
    return c >= 0x2028 ? String.fromCharCode(c) : '\n';
  }

  protected isDocumentIndicator(): boolean {
    const c = this.code();
    return (
      (c === MINUS || c === DOT) &&
      this.position === this.lineStart &&
      this.code(1) === c &&
      this.code(2) === c &&
      isBlankOrEnd(this.code(3))
    );
  }

  /** Skips a byte order mark at the start of a line. go-yaml looks for it at the start of its buffer, not here. */
  protected skipByteOrderMark(): void {
    if (this.position !== this.lineStart || this.text.charCodeAt(this.bufferStart) !== BOM) return;
    this.position += isHighSurrogate(this.code()) ? 2 : 1;
    this.need(1);
  }
}
