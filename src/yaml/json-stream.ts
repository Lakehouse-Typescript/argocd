/** Finds the JSON values in a stream like the `Decoder` of Go's `encoding/json`, with the same errors. */
import { ArgoError } from '../errors.ts';
import { quote, quoteRune } from '../gotemplate/strconv.ts';
import { byteLength, byteSlice, isPrint, isSpace, RUNE_ERROR } from '../gotemplate/text.ts';

const MAX_DEPTH = 10_000;
const SPACE = /[ \t\r\n]*/y;
const STRING_PART = /[^"\\\x00-\x1f]*/y;
const INTEGER = /0|[1-9]\d*/y;
const DIGITS = /\d+/y;
const ESCAPE = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/y;
/** An escape sequence that the end of the text has cut off. */
const CUT_ESCAPE = /\\(?:u[0-9a-fA-F]{0,3})?$/y;
const LITERALS: ReadonlyMap<string | undefined, string> = new Map([
  ['n', 'null'],
  ['t', 'true'],
  ['f', 'false'],
]);

/** Text that is not JSON. */
export class JsonSyntaxError extends ArgoError {
  /** How many bytes the original has read up to and including the wrong text. Undefined when the text ends too soon. */
  readonly offset: number | undefined;

  constructor(problem: string, offset?: number) {
    super('YAML_INVALID', problem);
    this.offset = offset;
  }
}

/** Reads one value after another from a text. */
export class JsonStream {
  private readonly text: string;
  private position = 0;
  /** Where the last value ended. */
  end = 0;

  constructor(text: string) {
    this.text = text;
  }

  /** The text of the next value. `undefined` at the end of the stream. */
  next(): string | undefined {
    this.skip(SPACE);
    if (this.position === this.text.length) return undefined;
    const start = this.position;
    this.skipValue();
    this.end = this.position;
    return this.text.slice(start, this.end);
  }

  /** Skips a value. `closers` holds the brackets that are missing at the current position. */
  private skipValue(): void {
    const closers: string[] = [];
    do {
      const isOpened = this.skipToken(closers);
      if (isOpened) continue;
      // After a value, its collection may end too, and so on.
      while (closers.length > 0) {
        const closer = closers[closers.length - 1];
        this.skip(SPACE);
        const c = this.text[this.position];
        if (c !== ',' && c !== closer) {
          this.fail(closer === ']' ? 'after array element' : 'after object key:value pair');
        }
        this.position++;
        if (c === ',') {
          if (closer === '}') this.skipKey();
          break;
        }
        closers.pop();
      }
    } while (closers.length > 0);
  }

  /** Skips a scalar or an empty collection. True when it has opened a collection instead. */
  private skipToken(closers: string[]): boolean {
    this.skip(SPACE);
    const c = this.text[this.position];
    const literal = LITERALS.get(c);
    if (c === '{' || c === '[') {
      if (closers.length >= MAX_DEPTH) throw this.error('exceeded max depth', 1);
      const closer = c === '{' ? '}' : ']';
      this.position++;
      this.skip(SPACE);
      if (this.text[this.position] !== closer) {
        closers.push(closer);
        if (c === '{') this.skipKey();
        return true;
      }
      this.position++;
    } else if (c === '"') this.skipString();
    else if (literal !== undefined) this.skipLiteral(literal);
    else if (c !== undefined && /^[-\d]/.test(c)) this.skipNumber();
    else this.fail('looking for beginning of value');
    return false;
  }

  private skip(pattern: RegExp): number {
    pattern.lastIndex = this.position;
    const length = pattern.exec(this.text)?.[0].length ?? 0;
    this.position += length;
    return length;
  }

  private skipKey(): void {
    this.skip(SPACE);
    if (this.text[this.position] !== '"') this.fail('looking for beginning of object key string');
    this.skipString();
    this.skip(SPACE);
    if (this.text[this.position] !== ':') this.fail('after object key');
    this.position++;
  }

  private skipLiteral(literal: string): void {
    for (const expected of literal) {
      if (this.text[this.position] !== expected) {
        this.fail(`in literal ${literal} (expecting '${expected}')`);
      }
      this.position++;
    }
  }

  private skipNumber(): void {
    const skipDigits = (pattern: RegExp): void => {
      if (this.skip(pattern) === 0) this.fail('in numeric literal');
    };
    if (this.text[this.position] === '-') this.position++;
    skipDigits(INTEGER);
    if (this.text[this.position] === '.') {
      this.position++;
      skipDigits(DIGITS);
    }
    if (/^[eE]/.test(this.text.charAt(this.position))) {
      this.position++;
      if (/^[-+]/.test(this.text.charAt(this.position))) this.position++;
      skipDigits(DIGITS);
    }
  }

  private skipString(): void {
    this.position++;
    for (;;) {
      this.skip(STRING_PART);
      const c = this.text[this.position];
      if (c === '"') break;
      if (c !== '\\') this.fail('in string');
      this.skipEscape();
    }
    this.position++;
  }

  private skipEscape(): void {
    if (this.skip(ESCAPE) > 0) return;
    if (this.skip(CUT_ESCAPE) > 0) throw truncated();
    const start = this.text.slice(this.position, this.position + 6);
    // Go cuts the sequence out by bytes.
    const wrong = byteSlice(start, 0, start[1] === 'u' ? 6 : 2);
    throw this.error(`invalid escape sequence ${show(wrong)} in string`, byteLength(wrong));
  }

  /** Reports the character at the current position. */
  private fail(where: string): never {
    const code = this.text.codePointAt(this.position);
    if (code === undefined) throw truncated();
    const problem = `invalid character ${quoteRune(code)} ${where}`;
    throw this.error(problem, byteLength(String.fromCodePoint(code)));
  }

  /** An error about some bytes at the current position. */
  private error(problem: string, length: number): JsonSyntaxError {
    return new JsonSyntaxError(problem, byteLength(this.text.slice(0, this.position)) + length);
  }
}

const truncated = (): JsonSyntaxError => new JsonSyntaxError('unexpected EOF');

/** Quotes an escape sequence like Go. */
function show(text: string): string {
  const needsEscape = Array.from(text, (char) => char.codePointAt(0) ?? 0).some(
    (code) => code === 0x60 || code === RUNE_ERROR || isSpace(code) || !isPrint(code),
  );
  return needsEscape ? quote(text) : `\`${text}\``;
}
