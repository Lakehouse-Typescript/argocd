/** The functions Argo CD adds to sprig for ApplicationSets and notifications. */

import type { CallContext } from './context.ts';
import { defineFunction, type FunctionMap } from './functions.ts';
import { SPRIG } from './sprig/index.ts';
import { assertionPanic } from './sprig/shared.ts';
import { replaceAll } from './sprig/strings.ts';
import { byteLength, fromCaller, toCaller, toLower, toUpper } from './text.ts';
import { type GoTime, Location, parseTime, RFC3339, TimeError } from './time.ts';
import { emptyUrl, formatUrl, parseUrl, queryEscape, type Url, UrlError } from './url.ts';
import {
  ANY,
  GoError,
  type GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  toGoValue,
  typeOf,
  type Value,
} from './values.ts';

/** How deeply `tpl` calls may nest. */
const MAX_TPL_DEPTH = 3;

const MAX_DNS_NAME = 253;

/** Turns a text into a valid DNS name; the function `normalize`. */
export function sanitizeName(text: string): string {
  return toLower(text)
    .replace(/[^-a-z0-9.]/gu, '-')
    .slice(0, MAX_DNS_NAME)
    .replace(/^[-.]+|(?<![-.])[-.]+$/g, '');
}

/**
 * The function `slugify`: a name of at most `maxLength` characters without dots. A smart cut ends after a whole
 * word, and does not happen when `maxLength` is 0 or less.
 */
export function slugifyName(text: string, maxLength = 50, smartTruncate = true): string {
  let slug = sanitizeName(text);
  if (!smartTruncate && slug.length >= maxLength) {
    slug = slug.slice(0, Math.max(maxLength, 0));
  }
  slug = slug
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!smartTruncate || maxLength <= 0 || slug.length <= maxLength) return slug;
  const cut = slug.lastIndexOf('-', maxLength);
  return slug.slice(0, cut < 0 ? maxLength : cut);
}

function slugify(_: CallContext, args: Value[]): string {
  const name = args.at(-1) ?? '';
  const [maxLength, smartTruncate] = args.slice(0, -1);
  if (maxLength !== undefined && !(maxLength instanceof GoInt && maxLength.type === 'int')) {
    assertionPanic(maxLength, 'int');
  }
  if (smartTruncate !== undefined && typeof smartTruncate !== 'boolean')
    assertionPanic(smartTruncate, 'bool');
  if (typeof name !== 'string') assertionPanic(name, 'string');
  if (maxLength !== undefined && maxLength.value < 0n && smartTruncate === false) {
    throw new GoError(`runtime error: slice bounds out of range [:${maxLength.value}]`);
  }
  return slugifyName(name, maxLength === undefined ? undefined : Number(maxLength.value), smartTruncate);
}

/** Converts a value to plain JSON data, with an integer beyond 2 ** 53 as `bigint`. */
export function toPlain(context: CallContext, value: Value, depth = 0): unknown {
  context.budget.spend(1);
  if (depth > 1000) throw new GoError('yaml: value is nested too deeply');
  if (value === null || value instanceof GoNil) return null;
  if (typeof value === 'string') return toCaller(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    const shown = Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
    throw new GoError(`error marshaling into JSON: json: unsupported value: ${shown}`);
  }
  if (value instanceof GoInt) {
    const number = Number(value.value);
    return Number.isSafeInteger(number) ? number : value.value;
  }
  if (value instanceof GoSlice) {
    if (value.isNil) return null;
    if (value.elem === 'uint8') {
      return Buffer.from(value.toArray().map((byte) => Number((byte as GoInt).value))).toString('base64');
    }
    return value.toArray().map((item) => toPlain(context, item, depth + 1));
  }
  if (value instanceof GoMap) {
    if (value.isNil) return null;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of value.keys()) out[toCaller(key)] = toPlain(context, value.get(key)!, depth + 1);
    return out;
  }
  if (value instanceof GoObject) return toPlain(context, value.toJson(), depth + 1);
  throw new GoError(`error marshaling into JSON: json: unsupported type: ${typeOf(value)}`);
}

/** YAML conversion as `sigs.k8s.io/yaml` does it. */
export interface YamlCodec {
  /** Parses one document into plain JSON data. */
  readonly parseYaml: (text: string) => unknown;
  /** Writes plain JSON data; integers beyond 2 ** 53 are `bigint`. */
  readonly stringifyYaml: (value: unknown) => string;
}

function parsed(codec: YamlCodec, { budget }: CallContext, text: string): Value {
  budget.text(text.length);
  try {
    return toGoValue(codec.parseYaml(toCaller(text)));
  } catch (error) {
    if (error instanceof RangeError || !(error instanceof Error)) throw error;
    throw new GoError(`error converting YAML to JSON: ${fromCaller(error.message)}`);
  }
}

/** The error for a document of another type than the function wants. */
function mismatch(value: Value, wanted: string): never {
  const kind = value instanceof GoMap ? 'object' : value instanceof GoSlice ? 'array' : describeScalar(value);
  throw new GoError(
    `error unmarshaling JSON: while decoding JSON: json: cannot unmarshal ${kind} into Go value of type ${wanted}`,
  );
}

function describeScalar(value: Value): string {
  if (typeof value === 'string') return 'string';
  return typeof value === 'boolean' ? 'bool' : 'number';
}

function tpl(context: CallContext, text: string, data: Value): string {
  if (context.tplDepth >= MAX_TPL_DEPTH) {
    throw new GoError(`maximum recursion depth ${MAX_TPL_DEPTH} exceeded in tpl function`);
  }
  context.tplDepth++;
  try {
    return context.render(text, data).replaceAll('<no value>', '');
  } finally {
    context.tplDepth--;
  }
}

/** The functions of an ApplicationSet with `goTemplate: true`. */
export function applicationSetFunctions(codec: YamlCodec): FunctionMap {
  return new Map([
    ...SPRIG,
    ['normalize', defineFunction('string -> string', (_, text) => sanitizeName(text))],
    ['slugify', defineFunction('...any -> string', slugify)],
    [
      'toYaml',
      defineFunction('any -> string', (context, value) => {
        const text = fromCaller(codec.stringifyYaml(toPlain(context, value)));
        context.budget.text(text.length);
        return text.endsWith('\n') ? text.slice(0, -1) : text;
      }),
    ],
    [
      'fromYaml',
      defineFunction('string -> dict', (context, text) => {
        const value = parsed(codec, context, text);
        if (value === null) return new GoMap(ANY, null);
        return value instanceof GoMap ? value : mismatch(value, `map[string]${ANY}`);
      }),
    ],
    [
      'fromYamlArray',
      defineFunction('string -> list', (context, text) => {
        const value = parsed(codec, context, text);
        if (value === null) return new GoSlice(ANY, null);
        return value instanceof GoSlice ? value : mismatch(value, `[]${ANY}`);
      }),
    ],
    ['tpl', defineFunction('string, any -> string', tpl)],
  ]);
}

/** The functions of a notification template: sprig. The helpers are data, see {@link notificationHelpers}. */
export function notificationFunctions(): FunctionMap {
  return new Map(SPRIG);
}

const LAYOUTS: Readonly<Record<string, string>> = {
  Layout: "01/02 03:04:05PM '06 -0700",
  ANSIC: 'Mon Jan _2 15:04:05 2006',
  UnixDate: 'Mon Jan _2 15:04:05 MST 2006',
  RubyDate: 'Mon Jan 02 15:04:05 -0700 2006',
  RFC822: '02 Jan 06 15:04 MST',
  RFC822Z: '02 Jan 06 15:04 -0700',
  RFC850: 'Monday, 02-Jan-06 15:04:05 MST',
  RFC1123: 'Mon, 02 Jan 2006 15:04:05 MST',
  RFC1123Z: 'Mon, 02 Jan 2006 15:04:05 -0700',
  RFC3339,
  RFC3339Nano: '2006-01-02T15:04:05.999999999Z07:00',
  Kitchen: '3:04PM',
  Stamp: 'Jan _2 15:04:05',
  StampMilli: 'Jan _2 15:04:05.000',
  StampMicro: 'Jan _2 15:04:05.000000',
  StampNano: 'Jan _2 15:04:05.000000000',
};

const DURATIONS: Readonly<Record<string, bigint>> = {
  Nanosecond: 1n,
  Microsecond: 1_000n,
  Millisecond: 1_000_000n,
  Second: 1_000_000_000n,
  Minute: 60_000_000_000n,
  Hour: 3_600_000_000_000n,
};

const GIT_TRANSPORTS: ReadonlySet<string> = new Set([
  'ssh',
  'git',
  'git+ssh',
  'http',
  'https',
  'ftp',
  'ftps',
  'rsync',
  'file',
]);
const SCP_SYNTAX = /^(?:[a-zA-Z0-9\-._~]+@)?([a-zA-Z0-9._-]+):([a-zA-Z0-9./_-]+)\??([^\n]*)$/;
const MAX_SCP_LENGTH = 2048;

/** Parses the address of a Git repository: a URL, `user@host:path`, or a local path. */
function parseGitUrl(text: string): Url {
  try {
    const url = parseUrl(text);
    if (GIT_TRANSPORTS.has(url.scheme)) return url;
  } catch (error) {
    if (!(error instanceof UrlError)) throw error;
  }
  const match = byteLength(text) > MAX_SCP_LENGTH ? null : SCP_SYNTAX.exec(text);
  if (match === null) return { ...emptyUrl(), scheme: 'file', path: text };
  const [, host = '', path = '', rawQuery = ''] = match;
  return { ...emptyUrl(), scheme: 'ssh', host, path, rawQuery };
}

/** `https://` in place of the scheme and the user of a repository address. */
function repositoryToHttps(text: string): string {
  return formatUrl({ ...parseGitUrl(text), scheme: 'https', userinfo: undefined });
}

/** The owner and the name of a repository, for example `argoproj/argo-cd`. */
function repositoryName(text: string): string {
  const path = parseGitUrl(text).path.replace(/\.git$/, '');
  const parts = path.split('/').filter((part) => part !== '');
  return parts.length >= 2 ? parts.slice(0, 2).join('/') : path;
}

function parseTimestamp(_: CallContext, text: string): GoTime {
  try {
    return parseTime(RFC3339, text, Location.utc);
  } catch (error) {
    if (error instanceof TimeError) throw new GoError(error.message);
    throw error;
  }
}

/** The variables that notification templates have in addition to the ones of the trigger. */
export interface NotificationHelpers {
  readonly time: GoMap;
  readonly strings: GoMap;
  readonly repo: GoMap;
}

/**
 * The variables `time`, `strings` and `repo` of a notification template, for example
 * `call .repo.RepoURLToHTTPS .app.spec.source.repoURL`.
 *
 * `repositoryFunctions` adds the functions of `repo` that need access to a repository: `GetCommitMetadata`, declared
 * as `string -> any`, and `GetAppDetails`, declared as ` -> any`. Both return a {@link GoStruct}.
 */
export function notificationHelpers(repositoryFunctions: FunctionMap = new Map()): NotificationHelpers {
  const convert = (run: (text: string) => string): GoFunction =>
    defineFunction('string -> string', ({ budget }, text) => {
      budget.text(text.length);
      return run(text);
    });
  return {
    time: new GoMap(ANY, [
      ['Parse', defineFunction('string -> time', parseTimestamp)],
      ['Now', SPRIG.get('now')!],
      ...Object.entries(DURATIONS).map(([name, value]) => [name, new GoInt('time.Duration', value)] as const),
      ...Object.entries(LAYOUTS),
    ]),
    strings: new GoMap(ANY, [
      [
        'ReplaceAll',
        defineFunction('string, string, string -> string', ({ budget }, text, from, to) =>
          replaceAll(budget, text, from, to),
        ),
      ],
      ['ToUpper', convert(toUpper)],
      ['ToLower', convert(toLower)],
    ]),
    repo: new GoMap(ANY, [
      ['RepoURLToHTTPS', convert(repositoryToHttps)],
      ['FullNameByRepoURL', convert(repositoryName)],
      ['QueryEscape', convert(queryEscape)],
      ...repositoryFunctions,
    ]),
  };
}
