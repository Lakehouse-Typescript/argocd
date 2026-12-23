/** Sprig's string functions. Lengths and positions count bytes of UTF-8, as in Go. */

import { randomInt } from 'node:crypto';
import type { Budget, CallContext } from '../context.ts';
import { sprintf } from '../fmt.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { quote } from '../strconv.ts';
import {
  byteLength,
  byteSlice,
  fromBytes,
  fromRunes,
  isDigit,
  isLetter,
  isLower,
  isSpace,
  isTitle,
  isUpper,
  split,
  splitN,
  toBytes,
  toLower,
  toLowerRune,
  toRunes,
  toTitleRune,
  toUpper,
  toUpperRune,
  trimSet,
  trimSpace,
} from '../text.ts';
import { GoError, type GoFunction, stringMap, type Value } from '../values.ts';
import { toDelimitedCase, toPascalCase } from './case.ts';
import { stringList, stringsOf, textOf } from './shared.ts';

function repeat({ budget }: CallContext, count: bigint, text: string): string {
  if (count < 0n) throw new GoError('strings: negative Repeat count');
  if (text === '' || count === 0n) return '';
  if (count * BigInt(byteLength(text)) >= 1n << 63n)
    throw new GoError('strings: Repeat output length overflow');
  budget.text(Number(count) * text.length);
  return text.repeat(Number(count));
}

/** `strings.ReplaceAll`: an empty `from` matches around every character. */
export function replaceAll(budget: Budget, text: string, from: string, to: string): string {
  const parts = split(text, from);
  budget.text(text.length + parts.length * to.length);
  return from === '' ? `${to}${parts.map((char) => char + to).join('')}` : parts.join(to);
}

function indent(context: CallContext, width: bigint, text: string): string {
  const padding = repeat(context, width, ' ');
  return padding + replaceAll(context.budget, text, '\n', `\n${padding}`);
}

function truncate(_: CallContext, limit: bigint, text: string): string {
  const length = byteLength(text);
  const count = Number(limit);
  if (count < 0) return length + count > 0 ? byteSlice(text, length + count) : text;
  return length > count ? byteSlice(text, 0, count) : text;
}

function substring(_: CallContext, start: bigint, end: bigint, text: string): string {
  const length = byteLength(text);
  const outOfRange = (range: string, suffix = ''): never => {
    throw new GoError(`runtime error: slice bounds out of range [${range}]${suffix}`);
  };
  if (start < 0n) {
    if (end < 0n) outOfRange(`:${end}`);
    if (end > BigInt(length)) outOfRange(`:${end}`, ` with length ${length}`);
    return byteSlice(text, 0, Number(end));
  }
  if (end < 0n || end > BigInt(length)) {
    if (start > BigInt(length)) outOfRange(`${start}:${length}`);
    return byteSlice(text, Number(start));
  }
  if (start > end) outOfRange(`${start}:${end}`);
  return byteSlice(text, Number(start), Number(end));
}

/** `goutils.AbbreviateFull`; an empty text when the width is too small. */
function abbreviate(text: string, left: number, width: number): string {
  const length = byteLength(text);
  if (width < 4 || length <= width) return width < 4 ? '' : text;
  const kept = width - 3;
  let offset = Math.min(left, length);
  if (length - offset < kept) offset = length - kept;
  if (offset <= 4) return `${byteSlice(text, 0, kept)}...`;
  if (width < 7) return '';
  if (offset + kept < length) return `...${abbreviate(byteSlice(text, offset), 0, kept)}`;
  return `...${byteSlice(text, length - kept)}`;
}

/** One character per byte, for functions that take text apart without regard to characters. */
function toRaw(text: string): string {
  return Buffer.from(toBytes(text)).toString('latin1');
}

function fromRaw(raw: string): string {
  return fromBytes(Buffer.from(raw, 'latin1'));
}

/** `goutils.WrapCustom`: breaks lines at spaces so that none is longer than `width` bytes. */
function wrap(budget: Budget, text: string, width: number, newLine: string, breakWords: boolean): string {
  const raw = toRaw(text);
  const separator = toRaw(newLine === '' ? '\n' : newLine);
  const size = Math.max(width, 1);
  const parts: string[] = [];
  let length = raw.length;
  let offset = 0;
  const line = (end: number, next: number): void => {
    length += separator.length;
    if (length > budget.limits.maxOutputLength) budget.text(length);
    parts.push(raw.slice(offset, end), separator);
    offset = next;
  };
  while (raw.length - offset > size) {
    if (raw[offset] === ' ') {
      offset++;
      continue;
    }
    // Only this part, because `lastIndexOf` would go on to the start of the text.
    const space = offset + raw.slice(offset, offset + size + 1).lastIndexOf(' ');
    if (space >= offset) {
      line(space, space + 1);
    } else if (breakWords) {
      line(offset + size, offset + size);
    } else {
      const next = raw.indexOf(' ', offset + size);
      if (next < 0) break;
      line(next, next + 1);
    }
  }
  budget.text(length);
  return fromRaw(parts.join('') + raw.slice(offset));
}

/** `strings.Title`: the first letter of every word in title case. */
function titleCase(_: CallContext, text: string): string {
  const isSeparator = (rune: number): boolean => {
    if (rune < 0x80) return !/[0-9A-Za-z_]/.test(String.fromCharCode(rune));
    return !isLetter(rune) && !isDigit(rune) && isSpace(rune);
  };
  let previous = 32;
  return fromRunes(
    toRunes(text).map((rune) => {
      const startsWord = isSeparator(previous);
      previous = rune;
      return startsWord ? toTitleRune(rune) : rune;
    }),
  );
}

function delimited(connector: '_' | '-'): GoFunction {
  return defineFunction('string -> string', ({ budget }, text) => {
    budget.spend(text.length / 8);
    return toDelimitedCase(text, connector);
  });
}

function untitle(_: CallContext, text: string): string {
  let startsWord = true;
  return fromRunes(
    toRunes(text).map((rune) => {
      if (isSpace(rune)) {
        startsWord = true;
        return rune;
      }
      const mapped = startsWord ? toLowerRune(rune) : rune;
      startsWord = false;
      return mapped;
    }),
  );
}

function swapCase(_: CallContext, text: string): string {
  let afterSpace = true;
  return fromRunes(
    toRunes(text).map((rune) => {
      const isFirst = afterSpace;
      afterSpace = false;
      if (isUpper(rune) || isTitle(rune)) return toLowerRune(rune);
      if (isLower(rune)) return isFirst ? toTitleRune(rune) : toUpperRune(rune);
      afterSpace = isSpace(rune);
      return rune;
    }),
  );
}

/** `goutils.Initials`; it takes every byte for a character. */
function initials(_: CallContext, text: string): string {
  let afterSpace = true;
  let out = '';
  for (const byte of toBytes(text)) {
    const isGap = isSpace(byte);
    if (afterSpace && !isGap) out += String.fromCharCode(byte);
    afterSpace = isGap;
  }
  return out;
}

/** `goutils.DeleteWhiteSpace`; it takes every byte for a character when there is something to delete. */
function removeSpace(_: CallContext, text: string): string {
  const bytes = toBytes(text);
  const kept = bytes.filter((byte) => !isSpace(byte));
  return kept.length === bytes.length ? text : Buffer.from(kept).toString('latin1');
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');

function randomText(alphabet: string) {
  return ({ budget }: CallContext, count: bigint): string => {
    if (count <= 0n) return '';
    budget.text(Number(count));
    budget.spend(Number(count) / 10);
    return Array.from({ length: Number(count) }, () => alphabet[randomInt(alphabet.length)]).join('');
  };
}

function shuffle({ budget }: CallContext, text: string): string {
  const runes = toRunes(text);
  budget.spend(runes.length / 10);
  for (let i = runes.length - 1; i > 0; i--) {
    const other = randomInt(i + 1);
    [runes[i], runes[other]] = [runes[other]!, runes[i]!];
  }
  return fromRunes(runes);
}

function present(values: readonly Value[]): Value[] {
  return values.filter((value) => value !== null);
}

/** The parts under the keys `_0`, `_1` and so on. */
function numbered(budget: Budget, parts: readonly string[]): ReturnType<typeof stringMap> {
  budget.spend(parts.length);
  return stringMap(parts.map((part, i) => [`_${i}`, part] as const));
}

const trimAll = defineFunction('string, string -> string', (_, cutset, text) => trimSet(text, cutset));

/** The string functions by name. */
export const STRINGS: FunctionMap = new Map([
  ['hello', defineFunction(' -> string', () => 'Hello!')],
  [
    'abbrev',
    defineFunction('int, string -> string', (_, width, text) =>
      width < 4n ? text : abbreviate(text, 0, Number(width)),
    ),
  ],
  [
    'abbrevboth',
    defineFunction('int, int, string -> string', (_, left, right, text) =>
      right < 4n || (left > 0n && right < 7n) ? text : abbreviate(text, Number(left), Number(right)),
    ),
  ],
  ['trunc', defineFunction('int, string -> string', truncate)],
  ['trim', defineFunction('string -> string', (_, text) => trimSpace(text))],
  ['upper', defineFunction('string -> string', (_, text) => toUpper(text))],
  ['lower', defineFunction('string -> string', (_, text) => toLower(text))],
  ['title', defineFunction('string -> string', titleCase)],
  ['untitle', defineFunction('string -> string', untitle)],
  ['substr', defineFunction('int, int, string -> string', substring)],
  ['repeat', defineFunction('int, string -> string', repeat)],
  ['trimall', trimAll],
  ['trimAll', trimAll],
  [
    'trimSuffix',
    defineFunction('string, string -> string', (_, suffix, text) =>
      suffix !== '' && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text,
    ),
  ],
  [
    'trimPrefix',
    defineFunction('string, string -> string', (_, prefix, text) =>
      text.startsWith(prefix) ? text.slice(prefix.length) : text,
    ),
  ],
  ['nospace', defineFunction('string -> string', removeSpace)],
  ['initials', defineFunction('string -> string', initials)],
  ['randAlphaNum', defineFunction('int -> string', randomText(LETTERS + DIGITS))],
  ['randAlpha', defineFunction('int -> string', randomText(LETTERS))],
  ['randAscii', defineFunction('int -> string', randomText(PRINTABLE))],
  ['randNumeric', defineFunction('int -> string', randomText(DIGITS))],
  ['swapcase', defineFunction('string -> string', swapCase)],
  ['shuffle', defineFunction('string -> string', shuffle)],
  ['snakecase', delimited('_')],
  ['camelcase', defineFunction('string -> string', (_, text) => toPascalCase(text))],
  ['kebabcase', delimited('-')],
  [
    'wrap',
    defineFunction('int, string -> string', ({ budget }, width, text) =>
      wrap(budget, text, Number(width), '', false),
    ),
  ],
  [
    'wrapWith',
    defineFunction('int, string, string -> string', ({ budget }, width, separator, text) =>
      wrap(budget, text, Number(width), separator, true),
    ),
  ],
  ['contains', defineFunction('string, string -> bool', (_, part, text) => text.includes(part))],
  ['hasPrefix', defineFunction('string, string -> bool', (_, prefix, text) => text.startsWith(prefix))],
  ['hasSuffix', defineFunction('string, string -> bool', (_, suffix, text) => text.endsWith(suffix))],
  [
    'quote',
    defineFunction('...any -> string', ({ budget }, values) =>
      present(values)
        .map((value) => quote(textOf(budget, value)))
        .join(' '),
    ),
  ],
  [
    'squote',
    defineFunction('...any -> string', ({ budget }, values) =>
      present(values)
        .map((value) => sprintf(budget, "'%v'", [value]))
        .join(' '),
    ),
  ],
  [
    'cat',
    defineFunction('...any -> string', ({ budget }, values) =>
      present(values)
        .map((value) => sprintf(budget, '%v', [value]))
        .join(' '),
    ),
  ],
  ['indent', defineFunction('int, string -> string', indent)],
  [
    'nindent',
    defineFunction('int, string -> string', (context, width, text) => `\n${indent(context, width, text)}`),
  ],
  [
    'replace',
    defineFunction('string, string, string -> string', ({ budget }, from, to, text) =>
      replaceAll(budget, text, from, to),
    ),
  ],
  [
    'plural',
    defineFunction('string, string, int -> string', (_, one, many, count) => (count === 1n ? one : many)),
  ],
  ['toString', defineFunction('any -> string', ({ budget }, value) => textOf(budget, value))],
  [
    'toStrings',
    defineFunction('any -> strings', ({ budget }, value) => stringList(stringsOf(budget, value))),
  ],
  [
    'join',
    defineFunction('string, any -> string', ({ budget }, separator, value) => {
      const parts = stringsOf(budget, value);
      budget.text(parts.reduce((sum, part) => sum + part.length + separator.length, 0));
      return parts.join(separator);
    }),
  ],
  [
    'split',
    defineFunction('string, string -> labels', ({ budget }, separator, text) =>
      numbered(budget, split(text, separator)),
    ),
  ],
  [
    'splitList',
    defineFunction('string, string -> strings', ({ budget }, separator, text) => {
      const parts = split(text, separator);
      budget.spend(parts.length);
      return stringList(parts);
    }),
  ],
  [
    'splitn',
    defineFunction('string, int, string -> labels', ({ budget }, separator, limit, text) =>
      numbered(budget, splitN(text, separator, Number(limit))),
    ),
  ],
]);
