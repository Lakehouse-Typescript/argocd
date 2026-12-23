/** A JSON parser that keeps large integers exact and reports errors in the words of Go's `encoding/json`. */
import type { Budget } from './budget.ts';
import { quoteCharacter } from './go-strings.ts';
import { replaceLoneSurrogates } from './lexer.ts';
import { decodeNumber, type JqObject, setKey } from './values.ts';

const MAX_DEPTH = 10_000;

/** What parsing costs is charged to this. */
export type Meter = Pick<Budget, 'step' | 'allocate'>;

/** Why a text is not JSON. `hasTrailingData` is set when a complete value is followed by something else. */
export interface JsonFailure {
  message: string;
  hasTrailingData: boolean;
}

class SyntaxFailure extends Error {}

interface Container {
  value: unknown[] | JqObject;
  key: string;
}

class JsonParser {
  private offset = 0;
  private readonly text: string;
  private readonly budget: Meter;
  private readonly numberOf: (text: string) => unknown;

  constructor(text: string, budget: Meter, numberOf: (text: string) => unknown) {
    this.text = text;
    this.budget = budget;
    this.numberOf = numberOf;
  }

  parse(): unknown {
    this.skipSpace();
    if (this.offset === this.text.length) throw new SyntaxFailure('EOF');
    const open: Container[] = [];
    for (;;) {
      this.budget.step(1);
      let value = this.parseScalarOrOpen(open);
      if (value === undefined) continue;
      // A complete value: add it to its container, and close containers that end here.
      for (;;) {
        const parent = open[open.length - 1];
        if (parent === undefined) return value;
        this.budget.allocate(16);
        if (Array.isArray(parent.value)) parent.value.push(value);
        else setKey(parent.value, parent.key, value);
        this.skipSpace();
        const isArray = Array.isArray(parent.value);
        const next = this.current(isArray ? 'after array element' : 'after object key:value pair', [
          ',',
          isArray ? ']' : '}',
        ]);
        this.offset++;
        if (next === ',') {
          this.skipSpace();
          if (!isArray) parent.key = this.parseKey();
          break;
        }
        open.pop();
        value = parent.value;
      }
    }
  }

  /** What is wrong with the text after the value, or `undefined` when there is none. */
  trailingData(): string | undefined {
    this.skipSpace();
    const code = this.text.codePointAt(this.offset);
    if (code === undefined) return undefined;
    return `invalid character ${quoteCharacter(String.fromCodePoint(code))} after top-level value`;
  }

  /** Reads a scalar, or an empty container; opens a container and returns `undefined` otherwise. */
  private parseScalarOrOpen(open: Container[]): unknown {
    this.skipSpace();
    const c = this.text[this.offset];
    if (c === '[' || c === '{') {
      if (open.length >= MAX_DEPTH) throw new SyntaxFailure('exceeded max depth');
      this.offset++;
      this.skipSpace();
      const value = c === '[' ? [] : {};
      if (this.text[this.offset] === (c === '[' ? ']' : '}')) {
        this.offset++;
        return value;
      }
      open.push({ value, key: c === '{' ? this.parseKey() : '' });
      return undefined;
    }
    if (c === '"') return this.parseString();
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return this.parseNumber();
    if (c === 't') return this.parseLiteral('true', true);
    if (c === 'f') return this.parseLiteral('false', false);
    if (c === 'n') return this.parseLiteral('null', null);
    return this.fail('looking for beginning of value');
  }

  private parseKey(): string {
    this.current('looking for beginning of object key string', ['"']);
    const key = this.parseString();
    this.skipSpace();
    this.current('after object key', [':']);
    this.offset++;
    return key;
  }

  private skipSpace(): void {
    while (' \t\r\n'.includes(this.text[this.offset] ?? '?')) this.offset++;
  }

  /** The character at the current position, which must be one of `allowed`. */
  private current(where: string, allowed: string[]): string {
    const c = this.text[this.offset];
    return c !== undefined && allowed.includes(c) ? c : this.fail(where);
  }

  private fail(where: string): never {
    const code = this.text.codePointAt(this.offset);
    if (code === undefined) throw new SyntaxFailure('unexpected EOF');
    throw new SyntaxFailure(`invalid character ${quoteCharacter(String.fromCodePoint(code))} ${where}`);
  }

  private parseLiteral(literal: string, value: unknown): unknown {
    for (const expected of literal) {
      if (this.text[this.offset] !== expected) {
        this.fail(`in literal ${literal} (expecting ${quoteCharacter(expected)})`);
      }
      this.offset++;
    }
    return value;
  }

  private parseNumber(): unknown {
    const start = this.offset;
    const digits = (): void => {
      if (!/[0-9]/.test(this.text[this.offset] ?? '')) this.fail('in numeric literal');
      while (/[0-9]/.test(this.text[this.offset] ?? '')) this.offset++;
    };
    if (this.text[this.offset] === '-') this.offset++;
    if (this.text[this.offset] === '0') this.offset++;
    else digits();
    if (this.text[this.offset] === '.') {
      this.offset++;
      digits();
    }
    if (this.text[this.offset] === 'e' || this.text[this.offset] === 'E') {
      this.offset++;
      if (this.text[this.offset] === '+' || this.text[this.offset] === '-') this.offset++;
      digits();
    }
    return this.numberOf(this.text.slice(start, this.offset));
  }

  private parseString(): string {
    const start = this.offset++;
    for (; ; this.offset++) {
      const c = this.text[this.offset];
      if (c === undefined || c < ' ') this.fail('in string');
      if (c === '"') break;
      if (c === '\\') this.skipEscape();
    }
    this.offset++;
    this.budget.step((this.offset - start) >>> 4);
    return replaceLoneSurrogates(JSON.parse(this.text.slice(start, this.offset)) as string);
  }

  /** Moves to the last character of an escape sequence. */
  private skipEscape(): void {
    const start = this.offset++;
    const c = this.text[this.offset];
    if (c === undefined) this.fail('in string');
    if (c !== undefined && '"\\/bfnrt'.includes(c)) return;
    if (c === 'u') {
      const digits = this.text.slice(this.offset + 1, this.offset + 5);
      if (/^[0-9a-fA-F]{4}$/.test(digits)) {
        this.offset += 4;
        return;
      }
      if (/^[0-9a-fA-F]{0,3}$/.test(digits)) {
        this.offset = this.text.length;
        this.fail('in string');
      }
      throw new SyntaxFailure(`invalid escape sequence \`${this.text.slice(start, start + 6)}\` in string`);
    }
    throw new SyntaxFailure(`invalid escape sequence \`${this.text.slice(start, start + 2)}\` in string`);
  }
}

/**
 * Parses exactly one JSON value.
 *
 * @param numberOf - makes a value of the spelling of a number. The default keeps the spelling, as jq does.
 */
export function parseJson(
  text: string,
  budget: Meter,
  numberOf: (text: string) => unknown = decodeNumber,
): { value: unknown } | JsonFailure {
  const parser = new JsonParser(text, budget, numberOf);
  try {
    const value = parser.parse();
    const message = parser.trailingData();
    return message === undefined ? { value } : { message, hasTrailingData: true };
  } catch (error) {
    if (error instanceof SyntaxFailure) return { message: error.message, hasTrailingData: false };
    throw error;
  }
}
