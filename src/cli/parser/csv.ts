/** One record of comma-separated values, with the rules and errors of Go's `encoding/csv`. */
import { ArgoError } from '../../errors.ts';
import { isSpace } from '../../gotemplate/text.ts';

/**
 * Reads the first record of a text; empty lines before it are skipped and what follows is ignored. An empty text has no
 * values. Throws INVALID_ARGUMENT with Go's message.
 */
export function readCsv(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r$/, '').replaceAll('\r\n', '\n').split('\n');
  const first = lines.findIndex((line, index) => line !== '' || index === lines.length - 1);
  if (lines[first] === '') throw new ArgoError('INVALID_ARGUMENT', 'EOF');
  return new Record(lines, first).read();
}

class Record {
  readonly #lines: string[];
  readonly #start: number;
  #line: number;
  #at = 0;

  constructor(lines: string[], start: number) {
    this.#lines = lines;
    this.#start = start;
    this.#line = start;
  }

  get #text(): string {
    return this.#lines[this.#line] ?? '';
  }

  read(): string[] {
    const fields: string[] = [];
    do fields.push(this.#text[this.#at] === '"' ? this.#quoted() : this.#plain());
    while (this.#text[this.#at++] === ',');
    return fields;
  }

  #plain(): string {
    const comma = this.#text.indexOf(',', this.#at);
    const field = this.#text.slice(this.#at, comma < 0 ? undefined : comma);
    const quote = field.indexOf('"');
    if (quote >= 0) throw this.#error(this.#line, this.#at + quote, 'bare " in non-quoted field');
    this.#at += field.length;
    return field;
  }

  /** A field in quotes may go on in the next lines. */
  #quoted(): string {
    const problem = 'extraneous or missing " in quoted-field';
    let field = '';
    this.#at++;
    for (;;) {
      const text = this.#text;
      const quote = text.indexOf('"', this.#at);
      if (quote < 0) {
        field += text.slice(this.#at);
        if (this.#line + 1 >= this.#lines.length) throw this.#error(this.#line, text.length, problem);
        field += '\n';
        this.#line++;
        this.#at = 0;
        continue;
      }
      field += text.slice(this.#at, quote);
      this.#at = quote + 1;
      const next = text[this.#at];
      if (next === undefined || next === ',') return field;
      if (next !== '"') throw this.#error(this.#line, quote, problem);
      field += '"';
      this.#at++;
    }
  }

  #error(line: number, at: number, problem: string): ArgoError {
    const column = Buffer.byteLength((this.#lines[line] ?? '').slice(0, at)) + 1;
    const start = line === this.#start ? '' : `record on line ${this.#start + 1}; `;
    return new ArgoError(
      'INVALID_ARGUMENT',
      `${start}parse error on line ${line + 1}, column ${column}: ${problem}`,
    );
  }
}

/** Writes one record without the line break. */
export const writeCsv = (values: readonly string[]): string => values.map(field).join(',');

function field(value: string): string {
  const needsQuotes = value === '\\.' || /[\n\r",]/.test(value) || isSpace(value.codePointAt(0) ?? 0x41);
  return needsQuotes ? `"${value.replaceAll('"', '""')}"` : value;
}
