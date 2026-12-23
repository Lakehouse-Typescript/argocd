/** What the server remembers while a user is at the provider: in an encrypted cookie, so any replica can go on. */
import { randomInt } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { parseUrl, type Url } from '../gotemplate/url.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type Cookie, TOKEN_COOKIE } from './cookies.ts';
import { decrypt, encrypt } from './crypto.ts';

const STATE_COOKIE = 'argocd.oauthstate';
const MAX_AGE_MS = 5 * 60_000;
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A text that nobody can guess, about 136 bits. */
export const randomText = (): string =>
  Array.from({ length: 24 }, () => LETTERS.charAt(randomInt(LETTERS.length))).join('');

/** What belongs to one login. */
export interface LoginState {
  /** The page to show afterwards. */
  readonly returnUrl: string;
  /** Secret of Proof Key for Code Exchange; empty without it. */
  readonly verifier: string;
}

/** How the cookie is made. */
export interface LoginStateOptions {
  readonly encryptionKey: Uint8Array;
  readonly isSecure: boolean;
}

const setCookie = (response: ServerResponse, value: string, expires: string, isSecure: boolean): void => {
  const secure = isSecure ? '; Secure' : '';
  response.appendHeader('Set-Cookie', `${STATE_COOKIE}=${value}${expires}; HttpOnly${secure}; SameSite=Lax`);
};

/** Stores the state in a cookie. The provider sends the returned text back together with the user. */
export function saveLoginState(
  response: ServerResponse,
  { returnUrl, verifier }: LoginState,
  { encryptionKey, isSecure }: LoginStateOptions,
): string {
  const nonce = randomText();
  const value = encrypt(`${nonce}\n${returnUrl}\n${verifier}`, encryptionKey).toString('hex');
  const expires = new Date(Date.now() + MAX_AGE_MS).toUTCString();
  setCookie(response, value, `; Expires=${expires}`, isSecure);
  return nonce;
}

/**
 * Reads the state back and removes the cookie. Throws INVALID_ARGUMENT unless `nonce` is what
 * {@link saveLoginState} returned to the same browser.
 */
export function takeLoginState(
  response: ServerResponse,
  cookies: readonly Cookie[],
  nonce: string,
  {
    encryptionKey,
    isSecure,
    allowedUrls,
    logger = silentLogger,
  }: LoginStateOptions & { readonly allowedUrls: readonly string[]; readonly logger?: Logger },
): LoginState {
  const cookie = cookies.find(({ name }) => name === STATE_COOKIE);
  if (cookie === undefined) throw new ArgoError('INVALID_ARGUMENT', 'http: named cookie not present');
  const text = decrypt(decodeHex(cookie.value), encryptionKey).toString('utf8');
  const [expected = '', returnUrl = '', ...verifier] = text.split('\n');
  if (!isAllowedUrl(returnUrl, allowedUrls)) {
    logger.warn(`Failed to verify app state - got invalid redirectURL ${quote(returnUrl.slice(0, 100))}`);
    throw new ArgoError('INVALID_ARGUMENT', 'failed to verify app state: invalid return URL');
  }
  if (expected !== nonce)
    throw new ArgoError('INVALID_ARGUMENT', `invalid state in '${TOKEN_COOKIE}' cookie`);
  setCookie(response, '', '', isSecure);
  return { returnUrl, verifier: verifier.join('\n') };
}

function decodeHex(text: string): Buffer {
  const wrong = /[^0-9a-f]/i.exec(text)?.[0];
  if (wrong !== undefined) {
    const code = wrong.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    throw new ArgoError('INVALID_ARGUMENT', `encoding/hex: invalid byte: U+${code} '${wrong}'`);
  }
  if (text.length % 2 === 1) throw new ArgoError('INVALID_ARGUMENT', 'encoding/hex: odd length hex string');
  return Buffer.from(text, 'hex');
}

function tryParse(url: string): Url | undefined {
  try {
    return parseUrl(url);
  } catch {
    return undefined;
  }
}

/** True when a URL is empty or has scheme and host of an allowed one and a path that starts with its path. */
export function isAllowedUrl(url: string, allowedUrls: readonly string[]): boolean {
  if (url === '') return true;
  const target = tryParse(url);
  if (target === undefined || /[\r\n]/.test(target.path)) return false;
  const path = posix.normalize(target.path || '/').replace(/(?<=.)\/$/, '');
  return allowedUrls.some((allowedUrl) => {
    const allowed = tryParse(allowedUrl);
    if (allowed === undefined) return false;
    const { scheme, host } = allowed;
    return scheme === target.scheme && host === target.host && path.startsWith(allowed.path || '/');
  });
}
