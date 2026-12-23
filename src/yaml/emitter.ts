/** Writes YAML like the emitter of go-yaml v2 as `sigs.k8s.io/yaml` uses it: sorted keys, two spaces of indentation. */
import { isObject } from '../json/index.ts';
import { MAX_DEPTH } from './parser.ts';
import { yamlError } from './reader.ts';
import { formatYamlFloat, resolvePlain } from './scalars.ts';

const LETTER = /\p{L}/u;
const isDigitChar = (char: string | undefined): boolean => char !== undefined && char >= '0' && char <= '9';

/** Key order of go-yaml v2: numbers inside keys compare by value and sort before letters. */
export function compareYamlKeys(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    const xLetter = LETTER.test(x);
    const yLetter = LETTER.test(y);
    if (xLetter && yLetter) return x.codePointAt(0)! - y.codePointAt(0)!;
    if (xLetter || yLetter) return yLetter ? -1 : 1;
    let xNumber = 0;
    let yNumber = 0;
    if (x === '0' || y === '0') {
      for (let j = i - 1; j >= 0 && isDigitChar(a[j]); j--) {
        if (a[j] !== '0') {
          xNumber = 1;
          yNumber = 1;
          break;
        }
      }
    }
    let xEnd = i;
    let yEnd = i;
    for (; isDigitChar(a[xEnd]); xEnd++) xNumber = xNumber * 10 + Number(a[xEnd]);
    for (; isDigitChar(b[yEnd]); yEnd++) yNumber = yNumber * 10 + Number(b[yEnd]);
    // Go adds the digits up in an int64, which wraps around.
    if (xEnd - i > 15 || yEnd - i > 15) {
      const wrap = (chars: string[], end: number): bigint =>
        BigInt.asIntN(64, BigInt(chars.slice(i, end).join('') || '0'));
      const order = wrap(a, xEnd) - wrap(b, yEnd);
      if (order !== 0n) return order < 0n ? -1 : 1;
    } else if (xNumber !== yNumber) return xNumber - yNumber;
    if (xEnd !== yEnd) return xEnd - yEnd;
    return x.codePointAt(0)! - y.codePointAt(0)!;
  }
  return a.length - b.length;
}

/** Text like base 60 numbers is quoted for the sake of other parsers. */
const BASE60 = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;
const SIMPLE = /^[A-Za-z_/][A-Za-z0-9_./-]*$/;
const SPECIAL = /[^\n\x20-\x7e\u00a0-\ud7ff\ue000-\ufefe\uff00-\ufffd]/;
const BREAK = /[\n\r\u0085\u2028\u2029]/;

type Style = 'plain' | 'single' | 'double' | 'literal';

function chooseStyle(text: string, isKey: boolean): Style {
  if (text === '') return 'double';
  if (SIMPLE.test(text) && text.length > 5) return 'plain';
  const special = SPECIAL.test(text) || / [\n\r\u0085\u2028\u2029]/.test(text);
  if (text.includes('\n')) {
    return special || text.endsWith(' ') ? 'double' : 'literal';
  }
  if (resolvePlain(text) !== undefined || (isKey && text === '<<') || BASE60.test(text)) return 'double';
  if (special || BREAK.test(text)) return 'double';
  const indicator =
    /^(?:---|\.\.\.)/.test(text) ||
    /^[#,[\]{}&*!|>'"%@`]/.test(text) ||
    /^[?:-](?:\s|$)/.test(text) ||
    /:(?:\s|$)/.test(text) ||
    /\s#/.test(text);
  return indicator || text.startsWith(' ') || text.endsWith(' ') ? 'single' : 'plain';
}

const ESCAPES: Record<string, string> = {
  '\0': '\\0',
  '\x07': '\\a',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\v': '\\v',
  '\f': '\\f',
  '\r': '\\r',
  '\x1b': '\\e',
  '"': '\\"',
  '\\': '\\\\',
  '\u0085': '\\N',
  '\u00a0': '\\_',
  '\u2028': '\\L',
  '\u2029': '\\P',
};

function escapeChar(char: string): string {
  const known = ESCAPES[char];
  if (known !== undefined) return known;
  const code = char.codePointAt(0)!;
  const hex = code.toString(16).toUpperCase();
  if (code <= 0xff) return `\\x${hex.padStart(2, '0')}`;
  return code <= 0xffff ? `\\u${hex.padStart(4, '0')}` : `\\U${hex.padStart(8, '0')}`;
}

const LINE_WIDTH = 80;

/** Writes a one-line scalar, folding it at spaces once a line is longer than 80 columns, as go-yaml does. */
function fold(text: string, style: Exclude<Style, 'literal'>, indent: string, column: number): string {
  const quote = style === 'plain' ? '' : style === 'single' ? "'" : '"';
  const canFold = column + text.length > LINE_WIDTH && text.includes(' ');
  if (!canFold && style === 'plain') return text;
  if (!canFold && style === 'single') return `'${text.replaceAll("'", "''")}'`;
  let out = quote;
  let position = column + quote.length;
  let afterSpace = false;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    if (char === ' ') {
      const inside = style === 'plain' || (i > 0 && i < chars.length - 1);
      if (!afterSpace && position > LINE_WIDTH && inside && (style === 'double' || chars[i + 1] !== ' ')) {
        out += `\n${indent}`;
        position = indent.length;
        if (style === 'double' && chars[i + 1] === ' ') {
          out += '\\';
          position++;
        }
      } else {
        out += char;
        position++;
      }
      afterSpace = true;
      continue;
    }
    let written = char;
    if (style === 'single' && char === "'") written = "''";
    else if (
      style === 'double' &&
      (char === '"' || char === '\\' || SPECIAL.test(char) || BREAK.test(char))
    ) {
      written = escapeChar(char);
    }
    out += written;
    position += written === char ? 1 : written.length;
    afterSpace = false;
  }
  return out + quote;
}

function literal(text: string, indent: string): string {
  let header = '|';
  if (/^[ \n\r\u0085\u2028\u2029]/.test(text)) header += '2';
  if (!BREAK.test(text.at(-1)!)) header += '-';
  else if (text.length === 1 || BREAK.test(text.at(-2)!)) header += '+';
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return `${header}\n${body
    .split('\n')
    .map((line) => (line === '' ? '' : indent + line))
    .join('\n')}`;
}

/** `column` is where the scalar starts; a simple key passes `undefined` and is never folded. */
function scalar(value: unknown, indent: string, column?: number): string {
  switch (typeof value) {
    case 'string': {
      const style = chooseStyle(value, column === undefined);
      return style === 'literal' ? literal(value, indent) : fold(value, style, indent, column ?? -Infinity);
    }
    case 'number':
      return formatNumber(value);
    case 'bigint':
      return value.toString();
    case 'boolean':
      return String(value);
    default:
      return 'null';
  }
}

/** Integers print in full, also where Go would hold them in a float. */
function formatNumber(value: number): string {
  if (Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
  return Number.isInteger(value) && value !== 0 && Math.abs(value) < 2 ** 63
    ? BigInt(value).toString()
    : formatYamlFloat(value);
}

/** Serialises a value like `sigs.k8s.io/yaml.Marshal`: sorted keys, two-space indentation, a final newline. */
export function stringifyYaml(value: unknown): string {
  const lines: string[] = [];
  writeNode(value, '', '', lines);
  return `${lines.join('\n')}\n`;
}

/** Joins several documents with `---`, as `argocd app manifests` prints them. */
export function stringifyYamlDocuments(values: readonly unknown[]): string {
  return values.map((value) => stringifyYaml(value)).join('---\n');
}

/**
 * Writes `value` after `lead`, the text already on the current line. After `-` or a lone `:` a collection starts on
 * that same line; after `key:` it starts on the next one.
 */
function writeNode(value: unknown, lead: string, indent: string, lines: string[], inline = false): void {
  // Each level but that of a sequence in a mapping adds two spaces.
  if (indent.length > 2 * MAX_DEPTH) throw yamlError(`exceeded max depth of ${MAX_DEPTH}`);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(join(lead, '[]'));
      return;
    }
    if (lead !== '' && !inline) lines.push(lead);
    value.forEach((item, index) => {
      writeNode(item, inline && index === 0 ? `${lead} -` : `${indent}-`, `${indent}  `, lines, true);
    });
    return;
  }
  if (isObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined);
    if (keys.length === 0) {
      lines.push(join(lead, '{}'));
      return;
    }
    keys.sort(compareYamlKeys);
    if (lead !== '' && !inline) lines.push(lead);
    keys.forEach((key, index) => {
      const item = value[key];
      const start = inline && index === 0 ? `${lead} ` : indent;
      if ((key.length > 32 && Buffer.byteLength(key) > 128) || BREAK.test(key)) {
        lines.push(`${start}? ${scalar(key, `${indent}  `, start.length + 2)}`);
        writeNode(item, `${indent}:`, `${indent}  `, lines, true);
        return;
      }
      // A sequence inside a mapping is not indented further.
      writeNode(item, `${start + scalar(key, '')}:`, Array.isArray(item) ? indent : `${indent}  `, lines);
    });
    return;
  }
  lines.push(join(lead, scalar(value, indent === '' ? '  ' : indent, lead === '' ? 0 : lead.length + 1)));
}

const join = (lead: string, text: string): string => (lead === '' ? text : `${lead} ${text}`);
