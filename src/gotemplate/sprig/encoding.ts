/** Sprig's functions for encodings, URLs, paths, regular expressions and versions. */

import { parseConstraint, parseVersion, SemverError } from '../../semver/index.ts';
import type { CallContext } from '../context.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { quoteMeta, Regex } from '../regex.ts';
import { fromBytes, toBytes } from '../text.ts';
import { emptyUrl, formatUrl, hostname, parseUrl, UrlError } from '../url.ts';
import { ANY, GoError, GoMap, GoSlice, kindOf } from '../values.ts';
import { VersionValue } from '../version.ts';
import { NIL_DEREFERENCE, reporting, stringList } from './shared.ts';

/** `base64.StdEncoding.DecodeString`. Throws a {@link GoError}. */
export function decodeBase64(text: string): Uint8Array {
  const data = toBytes(text);
  const corrupt = (at: number): never => {
    throw new GoError(`illegal base64 data at input byte ${at}`);
  };
  const isNewline = (at: number): boolean => data[at] === 10 || data[at] === 13;
  const digits: number[] = [];
  let i = 0;
  for (; i < data.length; i++) {
    const byte = data[i]!;
    if (isNewline(i)) continue;
    if (byte === 0x3d) break;
    if (!/[A-Za-z0-9+/]/.test(String.fromCharCode(byte))) corrupt(i);
    digits.push(byte);
  }
  const open = digits.length % 4;
  if (i === data.length) {
    // Go reports where the incomplete group starts, not counting line breaks in between.
    if (open !== 0) corrupt(i - open);
  } else {
    if (open < 2) corrupt(i);
    i++;
    if (open === 2) {
      while (isNewline(i)) i++;
      if (i === data.length) corrupt(i);
      if (data[i] !== 0x3d) corrupt(i - 1);
      i++;
    }
    while (isNewline(i)) i++;
    if (i < data.length) corrupt(i);
  }
  return Buffer.from(Buffer.from(digits).toString('latin1'), 'base64');
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function encodeBase32(_: CallContext, text: string): string {
  const bytes = toBytes(text);
  const out = Buffer.alloc(Math.ceil(bytes.length / 5) * 8, '=');
  let at = 0;
  let bits = 0;
  let count = 0;
  for (const byte of bytes) {
    bits = ((bits & 31) << 8) | byte;
    count += 8;
    for (; count >= 5; count -= 5) out[at++] = BASE32.charCodeAt((bits >> (count - 5)) & 31);
  }
  if (count > 0) out[at] = BASE32.charCodeAt((bits << (5 - count)) & 31);
  return out.toString('latin1');
}

/** `base32.StdEncoding.DecodeString`. Throws a {@link GoError}. */
function decodeBase32(text: string): Uint8Array {
  const data = toBytes(text).filter((byte) => byte !== 10 && byte !== 13);
  const corrupt = (at: number): never => {
    throw new GoError(`illegal base32 data at input byte ${at}`);
  };
  const out: number[] = [];
  let at = 0;
  let ended = false;
  while (at < data.length && !ended) {
    const group: number[] = [];
    while (group.length < 8 && !ended) {
      if (at === data.length) corrupt(data.length - group.length);
      const byte = data[at++]!;
      const left = data.length - at;
      if (byte === 0x3d && group.length >= 2 && left < 8) {
        if (left + group.length < 7) corrupt(data.length);
        for (let k = 0; k < 7 - group.length; k++) if (left > k && data[at + k] !== 0x3d) corrupt(at + k - 1);
        if (group.length === 3 || group.length === 6) corrupt(at - 1);
        ended = true;
      } else {
        const digit = byte === 0x3d ? -1 : BASE32.indexOf(String.fromCharCode(byte));
        if (digit < 0) corrupt(at - 1);
        group.push(digit);
      }
    }
    let bits = 0;
    let held = 0;
    for (const digit of group) {
      held = ((held << 5) | digit) & 0xfff;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        out.push((held >> bits) & 255);
      }
    }
  }
  return Uint8Array.from(out);
}

/** The decoded text, or the message of the error: sprig's decoders do not fail. */
function lenient(decode: (text: string) => Uint8Array) {
  return (_: CallContext, text: string): string => {
    try {
      return fromBytes(decode(text));
    } catch (error) {
      if (error instanceof GoError) return error.message;
      throw error;
    }
  };
}

function urlParse(_: CallContext, text: string): GoMap {
  try {
    const url = parseUrl(text);
    return new GoMap(ANY, [
      ['scheme', url.scheme],
      ['host', url.host],
      ['hostname', hostname(url.host)],
      ['path', url.path],
      ['query', url.rawQuery],
      ['opaque', url.opaque],
      ['fragment', url.fragment],
      ['userinfo', url.userinfo ?? ''],
    ]);
  } catch (error) {
    if (error instanceof UrlError) throw new GoError(`unable to parse url: ${error.message}`);
    throw error;
  }
}

function urlJoin(_: CallContext, parts: GoMap): string {
  const part = (key: string): string => {
    const value = parts.get(key);
    if (value === undefined || typeof value === 'string') return value ?? '';
    if (value === null) throw new GoError(NIL_DEREFERENCE);
    throw new GoError(`unable to parse ${key} key, must be of type string, but ${kindOf(value)} found`);
  };
  const url = emptyUrl();
  url.scheme = part('scheme');
  url.host = part('host');
  url.path = part('path');
  url.rawQuery = part('query');
  url.opaque = part('opaque');
  url.fragment = part('fragment');
  const userinfo = part('userinfo');
  if (userinfo !== '') {
    try {
      url.userinfo = parseUrl(`proto://${userinfo}@host`).userinfo;
    } catch (error) {
      if (error instanceof UrlError) throw new GoError(`unable to parse userinfo in dict: ${error.message}`);
      throw error;
    }
  }
  return formatUrl(url);
}

/** `path.Clean`. */
function cleanPath(path: string): string {
  const isRooted = path.startsWith('/');
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') out.push(part);
    else if (out.length > 0 && out.at(-1) !== '..') out.pop();
    else if (!isRooted) out.push(part);
  }
  return (isRooted ? '/' : '') + out.join('/') || '.';
}

/** `path.Base`. */
function basePath(path: string): string {
  if (path === '') return '.';
  const parts = path.split('/');
  while (parts.length > 0 && parts.at(-1) === '') parts.pop();
  return parts.at(-1) ?? '/';
}

const base = defineFunction('string -> string', (_, path) => basePath(path));
const dir = defineFunction('string -> string', (_, path) =>
  cleanPath(path.slice(0, path.lastIndexOf('/') + 1)),
);
const clean = defineFunction('string -> string', (_, path) => cleanPath(path));
const ext = defineFunction('string -> string', (_, path) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
});
const isAbs = defineFunction('string -> bool', (_, path) => path.startsWith('/'));

type Compile = (context: CallContext, pattern: string) => Regex;
const compile: Compile = ({ budget }, pattern) => new Regex(pattern, budget);
const mustCompile: Compile = ({ budget }, pattern) => Regex.must(pattern, budget);

/** The list of matches; Go gives a nil slice when there are none. */
function matches({ budget }: CallContext, items: string[] | undefined): GoSlice {
  if (items === undefined) return new GoSlice('string', null);
  budget.spend(items.length);
  return stringList(items);
}

/** The regular expression functions, which differ from their `must` variants in the text of errors only. */
function regexFunctions(prefix: 'regex' | 'mustRegex', regex: Compile) {
  return [
    [
      `${prefix}FindAll`,
      defineFunction('string, string, int -> strings', (context, pattern, text, limit) =>
        matches(context, regex(context, pattern).findAll(text, Number(limit))),
      ),
    ],
    [
      `${prefix}Find`,
      defineFunction('string, string -> string', (context, pattern, text) =>
        regex(context, pattern).find(text),
      ),
    ],
    [
      `${prefix}ReplaceAll`,
      defineFunction('string, string, string -> string', (context, pattern, text, replacement) =>
        regex(context, pattern).replaceAll(text, replacement, true),
      ),
    ],
    [
      `${prefix}ReplaceAllLiteral`,
      defineFunction('string, string, string -> string', (context, pattern, text, replacement) =>
        regex(context, pattern).replaceAll(text, replacement, false),
      ),
    ],
    [
      `${prefix}Split`,
      defineFunction('string, string, int -> strings', (context, pattern, text, limit) =>
        matches(context, regex(context, pattern).split(text, Number(limit))),
      ),
    ],
  ] as const;
}

function regexMatch(context: CallContext, pattern: string, text: string): boolean {
  try {
    return compile(context, pattern).test(text);
  } catch (error) {
    if (error instanceof GoError) return false;
    throw error;
  }
}

function semverCompare({ budget }: CallContext, constraint: string, version: string): boolean {
  budget.spend(3 * constraint.length);
  return reporting(SemverError, () => {
    const parsed = parseConstraint(constraint);
    return parsed.check(parseVersion(version));
  });
}

/** The functions of this file by name. */
export const ENCODINGS: FunctionMap = new Map([
  ['b64enc', defineFunction('string -> string', (_, text) => Buffer.from(toBytes(text)).toString('base64'))],
  ['b64dec', defineFunction('string -> string', lenient(decodeBase64))],
  ['b32enc', defineFunction('string -> string', encodeBase32)],
  ['b32dec', defineFunction('string -> string', lenient(decodeBase32))],
  ['urlParse', defineFunction('string -> dict', urlParse)],
  ['urlJoin', defineFunction('dict -> string', urlJoin)],
  ['base', base],
  ['dir', dir],
  ['clean', clean],
  ['ext', ext],
  ['isAbs', isAbs],
  ['osBase', base],
  ['osDir', dir],
  ['osClean', clean],
  ['osExt', ext],
  ['osIsAbs', isAbs],
  ['regexMatch', defineFunction('string, string -> bool', regexMatch)],
  [
    'mustRegexMatch',
    defineFunction('string, string -> bool', (context, pattern, text) =>
      compile(context, pattern).test(text),
    ),
  ],
  ...regexFunctions('regex', mustCompile),
  ...regexFunctions('mustRegex', compile),
  ['regexQuoteMeta', defineFunction('string -> string', (_, text) => quoteMeta(text))],
  [
    'semver',
    defineFunction(
      'string -> *semver.Version',
      (_, text) => new VersionValue(reporting(SemverError, () => parseVersion(text))),
    ),
  ],
  ['semverCompare', defineFunction('string, string -> bool', semverCompare)],
]);
