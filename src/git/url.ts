/** Repository URLs: comparison, classification and removal of credentials, with the exact rules of Argo CD. */
import { isIP } from 'node:net';
import { ArgoError } from '../errors.ts';
import { formatUrl, hostname, parseUrl, type Url, UrlError } from '../gotemplate/url.ts';

const MAX_SCP_URL_LENGTH = 2048;
const GIT_SCHEMES = new Set(['ssh', 'git', 'git+ssh', 'http', 'https', 'ftp', 'ftps', 'rsync', 'file']);

/** Parses a URL like Go does; `undefined` when it is not valid. */
export function tryParseUrl(text: string): Url | undefined {
  try {
    return parseUrl(text);
  } catch (error) {
    if (error instanceof UrlError) return undefined;
    throw error;
  }
}

/** The user name of an SSH URL (`ssh://user@host/path` or `user@host:path`), or `undefined` for any other URL. */
export const sshUserOf = (url: string): string | undefined => /^(?:ssh:\/\/)?([^/:]*?)@[^@]+$/.exec(url)?.[1];

/** True for `ssh://user@host/path` and `user@host:path`. */
export const isSshUrl = (url: string): boolean => sshUserOf(url) !== undefined;

/** True when the URL starts with `https://`. */
export const isHttpsUrl = (url: string): boolean => url.startsWith('https://');

/** True when the URL starts with `http://`. */
export const isHttpUrl = (url: string): boolean => url.startsWith('http://');

/** The URL without user name and password, for logs and errors. A URL that cannot be parsed is returned as it is. */
export function sanitizeRepoUrl(url: string): string {
  const parsed = tryParseUrl(url);
  if (parsed?.userinfo === undefined) return url;
  return formatUrl({ ...parsed, userinfo: undefined });
}

/**
 * Brings the different spellings of a repository URL into one form, which is `''` for an invalid URL. Meant for
 * comparisons and cache keys; the result is not a URL to connect to.
 */
export function normalizeGitUrl(url: string): string {
  let text = url.trim().toLowerCase();
  // `git@host:path` is not a URL: the colon would be read as the start of a port.
  if (isSshUrl(text) && !text.startsWith('ssh://')) text = `ssh://${text.replace(':', '/')}`;
  const parsed = tryParseUrl(text.replace(/\.git$/, ''));
  return parsed ? formatUrl(parsed).replace(/^ssh:\/\//, '') : '';
}

/** Like {@link normalizeGitUrl}, but returns an invalid URL unchanged, so that it can still be found and deleted. */
export const normalizeGitUrlAllowInvalid = (url: string): string => normalizeGitUrl(url) || url;

/** True when two URLs name the same repository. */
export function sameUrl(left: string, right: string): boolean {
  const normalized = normalizeGitUrlAllowInvalid(left);
  return normalized !== '' && normalized === normalizeGitUrlAllowInvalid(right);
}

/** The lower-case owner (first path element) of a repository URL. Throws when the URL has none. */
export function extractOrgFromRepoUrl(url: string): string {
  if (url === '') throw new ArgoError('INVALID_ARGUMENT', 'repo URL is empty');
  const readable = withoutMisplacedScheme(url);
  const sanitized = sanitizeRepoUrl(readable);
  const parsed = parseGitUrl(readable);
  const path = parsed.path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (path === '') {
    throw new ArgoError('INVALID_ARGUMENT', `repository URL "${sanitized}" does not contain a path`);
  }
  const slash = path.indexOf('/');
  if (slash > 0) return path.slice(0, slash).toLowerCase();
  throw new ArgoError(
    'INVALID_ARGUMENT',
    `could not extract organization from repository URL "${sanitized}": path "${path}" does not contain org/repo format`,
  );
}

/** `ssh://git@host:org/repo` mixes two notations; people use it, so it is read as `git@host:org/repo`. */
function withoutMisplacedScheme(url: string): string {
  if (!url.startsWith('ssh://git@')) return url;
  const remainder = url.slice('ssh://'.length);
  const colon = remainder.indexOf(':');
  if (colon < 0) return url;
  const afterColon = remainder.slice(colon + 1);
  const slash = afterColon.indexOf('/');
  const isPort = slash > 0 && /^[+-]?[0-9]+$/.test(afterColon.slice(0, slash));
  return isPort || slash === 0 ? url : remainder;
}

/** Reads all notations of Git URLs: real URLs, `user@host:path`, and local paths. */
function parseGitUrl(url: string): { host: string; path: string } {
  const parsed = tryParseUrl(url);
  if (parsed && GIT_SCHEMES.has(parsed.scheme)) return parsed;
  const scp =
    url.length <= MAX_SCP_URL_LENGTH &&
    /^(?:[a-zA-Z0-9\-._~]+@)?([a-zA-Z0-9._-]+):([a-zA-Z0-9./._-]+)(?:\?||$)(?:.*)$/.exec(url);
  if (scp) return { host: scp[1] ?? '', path: scp[2] ?? '' };
  return { host: '', path: url };
}

/** The host name of a GitHub base URL without its port; `github.com` when the URL is empty. */
export function domainFromBaseUrl(baseUrl: string): string {
  if (baseUrl === '') return 'github.com';
  if (baseUrl.includes('@') && baseUrl.includes(':') && !baseUrl.includes('://')) {
    const right = baseUrl.slice(baseUrl.indexOf('@') + 1);
    const host = right.split(':', 1)[0];
    if (host) return host;
    throw new ArgoError('INVALID_ARGUMENT', `failed to extract host from SSH-style URL: "${baseUrl}"`);
  }
  const url = /^(?:https?|ssh):\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`;
  let parsed: Url;
  try {
    parsed = parseUrl(url);
  } catch (error) {
    if (!(error instanceof UrlError)) throw error;
    throw new ArgoError('INVALID_ARGUMENT', `failed to parse URL "${url}": ${error.message}`, {
      cause: error,
    });
  }
  if (parsed.host === '') {
    throw new ArgoError('INVALID_ARGUMENT', `URL "${url}" parsed but host is empty`);
  }
  return /:[^:\]]*$/.test(parsed.host) ? hostname(parsed.host) : parsed.host;
}

/** Schemes that a proxy for `ssh` may have. */
export const SSH_PROXY_SCHEMES = ['socks5', 'socks5h'];
/** Schemes that a proxy for HTTP requests may have. */
export const HTTP_PROXY_SCHEMES = ['http', 'https', 'socks5', 'socks5h'];

/**
 * Checks a proxy URL from a repository secret: only the allowed schemes, a plain host name or address, and a port.
 * The value ends up in a shell script for `ssh`, so anything else is a chance for command injection.
 */
export function validateProxyUrl(proxy: string, schemes: readonly string[]): Url {
  const fail = (message: string): never => {
    throw new ArgoError('INVALID_ARGUMENT', message);
  };
  let parsed: Url;
  try {
    parsed = parseUrl(proxy);
  } catch (error) {
    if (!(error instanceof UrlError)) throw error;
    // The message of the parser contains the whole URL, which may hold a password.
    return fail('invalid proxy URL: it cannot be parsed');
  }
  if (!schemes.includes(parsed.scheme)) {
    fail(`invalid proxy scheme "${parsed.scheme}": only [${schemes.join(' ')}] are supported`);
  }
  const host = hostname(parsed.host);
  if (host === '') fail('proxy URL has empty hostname');
  if (host.includes(':')) {
    if (isIP(host) !== 6 || host.includes('%')) fail(`proxy hostname "${host}" is not a valid IPv6 address`);
  } else if (!/^[a-zA-Z0-9.-]+$/.test(host)) {
    fail(
      `proxy hostname "${host}" contains unsafe characters: only alphanumerics, hyphens, and dots are allowed`,
    );
  }
  const port = portOf(parsed);
  if (port === '') fail('proxy URL has no port');
  if (Number(port) < 1 || Number(port) > 65535) {
    fail(`proxy port "${port}" is not a valid TCP port (must be 1-65535)`);
  }
  return parsed;
}

/** The port of a parsed URL as text, `''` when it has none. */
export const portOf = (url: Url): string => /:([0-9]*)$/.exec(url.host)?.[1] ?? '';

/** The decoded user name and password of a parsed URL. */
export function credentialsOf(url: Url): { username: string; password: string | undefined } | undefined {
  if (url.userinfo === undefined) return undefined;
  const colon = url.userinfo.indexOf(':');
  return {
    username: decodeURIComponent(colon < 0 ? url.userinfo : url.userinfo.slice(0, colon)),
    password: colon < 0 ? undefined : decodeURIComponent(url.userinfo.slice(colon + 1)),
  };
}
