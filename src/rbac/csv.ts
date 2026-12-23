/** Reading of one line of a policy, with the quoting rules and the errors of Go's `encoding/csv`. */
import { ArgoError } from '../errors.ts';
import { isSpace } from '../gotemplate/text.ts';

/** Splits a line at its commas. White space before a field is dropped and a field in quotes may have commas. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let at = 0;
  for (;;) {
    while (at < line.length && isSpace(line.charCodeAt(at))) at++;
    const field = line[at] === '"' ? quotedField(line, at + 1) : plainField(line, at);
    fields.push(field.text);
    if (field.end >= line.length) return fields;
    at = field.end + 1;
  }
}

type Field = { text: string; end: number };

function plainField(line: string, start: number): Field {
  const comma = line.indexOf(',', start);
  const end = comma < 0 ? line.length : comma;
  const text = line.slice(start, end);
  const quote = text.indexOf('"');
  if (quote >= 0) throw csvError(line, start + quote, 'bare " in non-quoted field');
  return { text, end };
}

function quotedField(line: string, start: number): Field {
  let text = '';
  for (let at = start; ; at += 2) {
    const quote = line.indexOf('"', at);
    if (quote < 0) throw csvError(line, line.length, 'extraneous or missing " in quoted-field');
    text += line.slice(at, quote);
    const next = line[quote + 1];
    if (next === undefined || next === ',') return { text, end: quote + 1 };
    if (next !== '"') throw csvError(line, quote, 'extraneous or missing " in quoted-field');
    text += '"';
    at = quote;
  }
}

function csvError(line: string, at: number, reason: string): ArgoError {
  const column = Buffer.byteLength(line.slice(0, at)) + 1;
  return new ArgoError('CONFIG_INVALID', `parse error on line 1, column ${column}: ${reason}`);
}
