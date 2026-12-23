/** Reads the URLs of requests as Go's `net/url` does. */
import type { IncomingMessage } from 'node:http';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { decodeUtf8 } from './wire.ts';

/** Path of a request without the query, still escaped. */
export function rawPath(request: IncomingMessage): string {
  const target = request.url ?? '/';
  const path = target.split('?', 1)[0] ?? '';
  if (path.startsWith('/')) return path;
  // Proxies send whole URLs.
  return URL.canParse(target) ? new URL(target).pathname : path;
}

/** The part of the URL after the question mark. */
export function rawQuery(request: IncomingMessage): string {
  const target = request.url ?? '';
  const at = target.indexOf('?');
  return at < 0 ? '' : target.slice(at + 1);
}

const BROKEN_ESCAPE = /%(?![0-9a-fA-F]{2}).{0,2}/s;

/** True when every `%` in the path starts an escape. Go refuses other requests. */
export const hasValidPath = (request: IncomingMessage): boolean => !BROKEN_ESCAPE.test(rawPath(request));

/** Resolves the escapes of a path. Bytes that are not UTF-8 become U+FFFD. Throws INVALID_ARGUMENT. */
export function unescapePath(path: string): string {
  const broken = BROKEN_ESCAPE.exec(path);
  if (broken !== null) throw new ArgoError('INVALID_ARGUMENT', `invalid URL escape ${quote(broken[0])}`);
  // Node gives bytes that are not ASCII as Latin-1.
  const text = path.replace(/%(..)/g, (_, digits: string) =>
    String.fromCharCode(Number.parseInt(digits, 16)),
  );
  return decodeUtf8(Buffer.from(text, 'latin1'));
}

/** Resolves the escapes in a part of a query, where a plus sign is a space. Throws INVALID_ARGUMENT. */
export const unescapeQuery = (text: string): string => unescapePath(text.replaceAll('+', ' '));

/** Most parameters that a query may have. */
const MAX_PARAMETERS = 10_000;

/** Reads the parameters of a query with all their values. Throws INVALID_ARGUMENT. */
export function parseQuery(query: string): Map<string, string[]> {
  const parts = query.split('&', MAX_PARAMETERS + 1);
  if (parts.length > MAX_PARAMETERS)
    throw new ArgoError('INVALID_ARGUMENT', 'number of URL query parameters exceeded limit');
  if (query.includes(';')) throw new ArgoError('INVALID_ARGUMENT', 'invalid semicolon separator in query');
  const parameters = new Map<string, string[]>();
  for (const part of parts) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const name = unescapeQuery(at < 0 ? part : part.slice(0, at));
    const value = at < 0 ? '' : unescapeQuery(part.slice(at + 1));
    const values = parameters.get(name);
    if (values === undefined) parameters.set(name, [value]);
    else values.push(value);
  }
  return parameters;
}

/** The first value of a parameter, as Go's `URL.Query().Get`: a wrong query has no parameters. */
export function queryValue(request: IncomingMessage, name: string): string {
  try {
    return parseQuery(rawQuery(request)).get(name)?.[0] ?? '';
  } catch {
    return '';
  }
}
