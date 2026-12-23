/** Go's `net/url`: parsing, escaping and printing of URLs. */

import { AddressError, parseAddress } from './ip.ts';
import { quote } from './strconv.ts';
import { canonical, toBytes, toLower } from './text.ts';

/** Thrown for a URL that cannot be parsed, with Go's message. */
export class UrlError extends Error {}

/** The characters each part of a URL keeps; letters, digits and `-._~` are kept everywhere. */
const KEPT = {
  path: '$&+,/:;=@',
  host: '!"$&\'()*+,:;<=>[]',
  zone: '!"$&\'()*+,:;<=>[]',
  userinfo: '$&+,;=',
  query: '',
  fragment: '!$&()*+,/:;=?@',
} as const;

type Part = keyof typeof KEPT;

function isKept(code: number, part: Part): boolean {
  const char = String.fromCharCode(code);
  return code < 0x80 && (/[A-Za-z0-9\-._~]/.test(char) || KEPT[part].includes(char));
}

function encodePart(text: string, part: Part): string {
  if (/^[A-Za-z0-9\-._~]*$/.test(text)) return text;
  let out = '';
  for (const byte of toBytes(text)) {
    if (isKept(byte, part)) out += String.fromCharCode(byte);
    else if (byte === 32 && part === 'query') out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** `url.QueryEscape`. */
export function queryEscape(text: string): string {
  return encodePart(text, 'query');
}

function decodePart(text: string, part: Part): string {
  const isHost = part === 'host' || part === 'zone';
  let out = '';
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (code === 37) {
      const triple = text.slice(i, i + 3);
      const invalid = (): never => {
        throw new UrlError(`invalid URL escape ${quote(triple)}`);
      };
      if (!/^%[0-9a-fA-F]{2}$/.test(triple)) invalid();
      const value = Number.parseInt(triple.slice(1), 16);
      if (part === 'host' && value < 0x80 && triple !== '%25') invalid();
      if (part === 'zone' && triple !== '%25' && value !== 32 && !isKept(value, 'host')) invalid();
      out += String.fromCharCode(value < 0x80 ? value : 0xdc00 + value);
      i += 3;
      continue;
    }
    if (isHost && code < 0x80 && !isKept(code, part)) {
      throw new UrlError(`invalid character ${quote(text[i]!)} in host name`);
    }
    out += text[i];
    i++;
  }
  return canonical(out);
}

/** The parts of a URL as Go's `url.URL` holds them. */
export interface Url {
  scheme: string;
  opaque: string;
  /** The user name and password in escaped form; `undefined` when the URL has none. */
  userinfo: string | undefined;
  host: string;
  path: string;
  /** The path as written, when that differs from the default escaping. */
  rawPath: string;
  forceQuery: boolean;
  rawQuery: string;
  fragment: string;
  rawFragment: string;
  /** The URL had no `//` after its scheme. */
  omitHost: boolean;
}

/** A URL without any parts. */
export function emptyUrl(): Url {
  return {
    scheme: '',
    opaque: '',
    userinfo: undefined,
    host: '',
    path: '',
    rawPath: '',
    forceQuery: false,
    rawQuery: '',
    fragment: '',
    rawFragment: '',
    omitHost: false,
  };
}

function cut(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + separator.length)];
}

/** `url.Parse`. Throws a {@link UrlError}. */
export function parseUrl(text: string): Url {
  const [main, fragment] = cut(text, '#');
  const attempt = <T>(input: string, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (error instanceof UrlError) throw new UrlError(`parse ${quote(input)}: ${error.message}`);
      throw error;
    }
  };
  const url = attempt(main, () => parseWithoutFragment(main));
  if (fragment !== '') {
    url.fragment = attempt(text, () => decodePart(fragment, 'fragment'));
    if (encodePart(url.fragment, 'fragment') !== fragment) url.rawFragment = fragment;
  }
  return url;
}

function parseWithoutFragment(text: string): Url {
  const url = emptyUrl();
  if (/[\x00-\x1f\x7f]/.test(text)) throw new UrlError('net/url: invalid control character in URL');
  if (text === '*') {
    url.path = '*';
    return url;
  }
  if (text[0] === ':') throw new UrlError('missing protocol scheme');
  let rest = text;
  const scheme = /^([A-Za-z][A-Za-z0-9+\-.]*):/.exec(text);
  if (scheme !== null) {
    url.scheme = toLower(scheme[1]!);
    rest = text.slice(scheme[0].length);
  }
  if (rest.indexOf('?') === rest.length - 1 && rest !== '') {
    url.forceQuery = true;
    rest = rest.slice(0, -1);
  } else {
    [rest, url.rawQuery] = cut(rest, '?');
  }
  if (rest[0] !== '/') {
    if (url.scheme !== '') {
      url.opaque = rest;
      return url;
    }
    if (cut(rest, '/')[0].includes(':')) {
      throw new UrlError('first path segment in URL cannot contain colon');
    }
  }
  if ((url.scheme !== '' || !rest.startsWith('///')) && rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2);
    const authority = slash < 0 ? rest.slice(2) : rest.slice(2, slash);
    rest = slash < 0 ? '' : rest.slice(slash);
    parseAuthority(url, authority);
  } else if (url.scheme !== '' && rest[0] === '/') {
    url.omitHost = true;
  }
  url.path = decodePart(rest, 'path');
  if (encodePart(url.path, 'path') !== rest) url.rawPath = rest;
  return url;
}

function parseAuthority(url: Url, authority: string): void {
  const at = authority.lastIndexOf('@');
  url.host = parseHost(url.scheme, authority.slice(at + 1));
  if (at < 0) return;
  const userinfo = authority.slice(0, at);
  if (!/^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(userinfo)) throw new UrlError('net/url: invalid userinfo');
  const colon = userinfo.indexOf(':');
  const user = colon < 0 ? userinfo : userinfo.slice(0, colon);
  url.userinfo = encodePart(decodePart(user, 'userinfo'), 'userinfo');
  if (colon >= 0)
    url.userinfo += `:${encodePart(decodePart(userinfo.slice(colon + 1), 'userinfo'), 'userinfo')}`;
}

function checkPort(port: string): void {
  if (!/^(?::[0-9]*)?$/.test(port)) throw new UrlError(`invalid port ${quote(port)} after host`);
}

function parseHost(scheme: string, host: string): string {
  const open = host.lastIndexOf('[');
  if (open > 0) throw new UrlError('invalid IP-literal');
  if (open === 0) return parseBracketedHost(host);
  const first = host.indexOf(':');
  if (first >= 0)
    checkPort(host.slice(scheme === 'http' || scheme === 'https' ? first : host.lastIndexOf(':')));
  return decodePart(host, 'host');
}

function parseBracketedHost(host: string): string {
  const close = host.lastIndexOf(']');
  if (close < 0) throw new UrlError("missing ']' in host");
  const port = host.slice(close + 1);
  checkPort(port);
  const name = host.slice(1, close);
  const zone = name.indexOf('%25');
  const address =
    zone < 0
      ? decodePart(name, 'host')
      : decodePart(name.slice(0, zone), 'host') + decodePart(name.slice(zone), 'zone');
  try {
    if (parseAddress(address).bytes.length === 4) throw new UrlError('invalid IP-literal');
  } catch (error) {
    if (error instanceof AddressError) throw new UrlError(`invalid host: ${error.message}`);
    throw error;
  }
  return `[${address}]${port}`;
}

/** The host without its port and without the brackets of an IPv6 address: `URL.Hostname`. */
export function hostname(host: string): string {
  const colon = host.lastIndexOf(':');
  const name = colon >= 0 && /^:[0-9]*$/.test(host.slice(colon)) ? host.slice(0, colon) : host;
  return name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
}

/** Uses the text the URL was written with when it means the same as the decoded part. */
function preferRaw(raw: string, decoded: string, part: 'path' | 'fragment'): string {
  const isValid = [...raw].every(
    (char) => "!$&'()*+,;=:@[]%".includes(char) || (char.length === 1 && isKept(char.charCodeAt(0), part)),
  );
  if (raw !== '' && isValid) {
    try {
      if (decodePart(raw, part) === decoded) return raw;
    } catch (error) {
      if (!(error instanceof UrlError)) throw error;
    }
  }
  return encodePart(decoded, part);
}

/** `URL.String`. */
export function formatUrl(url: Url): string {
  let out = url.scheme === '' ? '' : `${url.scheme}:`;
  if (url.opaque !== '') {
    out += url.opaque;
  } else {
    const hasAuthority = url.host !== '' || url.userinfo !== undefined;
    if ((url.scheme !== '' && !url.omitHost) || hasAuthority) {
      if (hasAuthority || url.path !== '') out += '//';
      if (url.userinfo !== undefined) out += `${url.userinfo}@`;
      out += encodePart(url.host, 'host');
    }
    let path = url.path === '*' && url.rawPath === '' ? '*' : preferRaw(url.rawPath, url.path, 'path');
    if (url.omitHost && !hasAuthority && path.startsWith('//')) {
      out += '%2F';
      path = path.slice(1);
    }
    if (path !== '' && path[0] !== '/' && url.host !== '') out += '/';
    if (out === '' && cut(path, '/')[0].includes(':')) out += './';
    out += path;
  }
  if (url.forceQuery || url.rawQuery !== '') out += `?${url.rawQuery}`;
  if (url.fragment !== '') out += `#${preferRaw(url.rawFragment, url.fragment, 'fragment')}`;
  return out;
}
