/** Cookies, among them the one with the token, which browsers only keep in pieces when it is long. */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Environment, EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { parseInteger } from '../settings/go-decode.ts';

/** The cookie with the session token. */
export const TOKEN_COOKIE = 'argocd.token';

/** Longest cookie that all browsers keep, with name and attributes. */
const MAX_LENGTH = 4093;

/** A cookie of a request. */
export interface Cookie {
  readonly name: string;
  readonly value: string;
}

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Everything printable except quotes, semicolons and backslashes. */
const VALUE = /^[ !#-:<-[\]-~]*$/;

/** The cookies of a request. Those that are not well-formed are left out. */
export function cookiesOf(request: Pick<IncomingMessage, 'headers'>): Cookie[] {
  return (request.headers.cookie ?? '').split(';').flatMap((part) => {
    const text = part.trim();
    const at = text.indexOf('=');
    const name = (at === -1 ? text : text.slice(0, at)).trim();
    const raw = at === -1 ? '' : text.slice(at + 1);
    const value = raw.length > 1 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    return NAME.test(name) && VALUE.test(value) ? [{ name, value }] : [];
  });
}

/**
 * Splits a value into cookies that browsers accept. The first one starts with their number, unless there is only one.
 * Throws INVALID_ARGUMENT when it takes more than `ARGOCD_MAX_COOKIE_NUMBER` cookies, by default 20.
 */
export function splitCookie(
  name: string,
  value: string,
  attributes: readonly string[],
  env: Environment = process.env,
): string[] {
  const suffix = attributes.length === 0 ? '' : `; ${attributes.join('; ')}`;
  const size = MAX_LENGTH - (name.length + 3) - suffix.length;
  const count = Math.ceil(value.length / size);
  const limit = new EnvironmentReader(env).integer(
    'ARGOCD_MAX_COOKIE_NUMBER',
    20,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (count > limit)
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `the authentication token is ${value.length} characters long and requires ${count} cookies but the max number of cookies is ${limit}. Contact your Argo CD administrator to increase the max number of cookies`,
    );
  return Array.from({ length: count }, (_, index) => {
    const chunk = value.slice(index * size, (index + 1) * size);
    if (index > 0) return `${name}-${index}=${chunk}${suffix}`;
    return `${name}=${count === 1 ? '' : `${count}:`}${chunk}${suffix}`;
  });
}

/** Puts a value together that {@link splitCookie} has split. Throws when there is none or its start is broken. */
export function joinCookies(name: string, cookies: readonly Cookie[]): string {
  const values = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
  const first = values.get(name);
  if (first === undefined) throw new ArgoError('INVALID_ARGUMENT', `failed to retrieve cookie ${name}`);
  const parts = first.split(':');
  if (parts.length > 2) throw new ArgoError('INVALID_ARGUMENT', `invalid cookie for key ${name}`);
  if (parts.length === 1) return first;
  const [count = '', start = ''] = parts;
  const total = parseInteger(count, 'Atoi');
  let joined = start;
  // The number comes from the browser, so it must not decide how much work this is.
  for (let index = 1; index < Math.min(total, values.size + 1); index++)
    joined += values.get(`${name}-${index}`) ?? '';
  return joined;
}

/** Sends the session token to the browser. An empty one changes nothing. Throws like {@link splitCookie}. */
export function setTokenCookie(
  response: ServerResponse,
  token: string,
  { baseHref, isSecure }: { readonly baseHref: string; readonly isSecure: boolean },
  env: Environment = process.env,
): void {
  const attributes = [cookiePath(baseHref), 'SameSite=lax', 'httpOnly', ...(isSecure ? ['Secure'] : [])];
  try {
    for (const cookie of splitCookie(TOKEN_COOKIE, token, attributes, env))
      response.appendHeader('Set-Cookie', cookie);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', `error creating cookie metadata: ${errorMessage(error)}`);
  }
}

const cookiePath = (baseHref: string): string => `path=/${baseHref.replace(/^\/+/, '').replace(/\/+$/, '')}`;
