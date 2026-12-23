/** Access tokens from OAuth 2 token endpoints. */
import { constants, createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { ArgoError } from '../errors.ts';
import type { HttpRequest } from '../git/http.ts';
import { getString, parseJsonObject, stringifyJson } from '../json/index.ts';
import { type CloudAnswer, type CloudSend, readAnswer, sendCloudRequest } from './http.ts';

/** A token with the time at which it expires, in milliseconds since 1970. */
export interface AccessToken {
  token: string;
  expiresAt: number;
}

/** How a token request is sent. */
export interface TokenRequestOptions extends Pick<HttpRequest, 'tls' | 'proxy' | 'timeoutMs' | 'signal'> {
  /** Header fields besides the usual ones. */
  headers?: Record<string, string>;
  /** Sends the requests, for tests. */
  send?: CloudSend | undefined;
}

const DEFAULT_LIFETIME_SECONDS = 3600;
const MAX_ERROR_LENGTH = 1024;

/** Sends a token request. */
export async function requestOAuthToken(
  url: string,
  form: Record<string, string>,
  { send = sendCloudRequest, headers, ...options }: TokenRequestOptions,
): Promise<AccessToken> {
  const answer = await send({
    ...options,
    url,
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });
  if (answer.status < 200 || answer.status > 299) throw oauthError(answer);
  return readToken(answer.text);
}

/** Reads a token and its lifetime from the answer of a token endpoint. */
export function readToken(text: string): AccessToken {
  const body = readAnswer(text, 'the token endpoint');
  const token = getString(body, 'access_token');
  if (token === '') throw new ArgoError('UNAUTHENTICATED', 'oauth2: server response missing access_token');
  // Some endpoints send the number as a text.
  const seconds = Number(body['expires_in'] ?? DEFAULT_LIFETIME_SECONDS);
  return { token, expiresAt: Date.now() + (seconds || 0) * 1000 };
}

function oauthError({ status, statusText, text }: CloudAnswer): ArgoError {
  const code = status < 500 ? 'UNAUTHENTICATED' : 'UNAVAILABLE';
  try {
    const body = parseJsonObject(text);
    const error = getString(body, 'error');
    const description = getString(body, 'error_description');
    if (error) return new ArgoError(code, `oauth2: "${error}"${description ? ` "${description}"` : ''}`);
  } catch {
    // Not JSON: show the text.
  }
  const excerpt = text.slice(0, MAX_ERROR_LENGTH).trim();
  return new ArgoError(code, `oauth2: cannot fetch token: ${statusText}\nResponse: ${excerpt}`);
}

/** Reads a private key in PEM format; `message` is the error for any other text. */
export function readPrivateKey(pem: string, message: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    // The error of the crypto library may quote the input.
    throw new ArgoError('INVALID_ARGUMENT', message);
  }
}

/** The header of a token, which names the kind of signature. */
export interface JwtHeader {
  readonly alg: 'RS256' | 'PS256';
  readonly [name: string]: unknown;
}

/** Makes a JSON Web Token with an RSA signature. */
export function signJwt(header: JwtHeader, claims: object, key: KeyObject): string {
  const encode = (value: object): string => Buffer.from(stringifyJson(value)).toString('base64url');
  const content = `${encode(header)}.${encode(claims)}`;
  const { RSA_PKCS1_PADDING, RSA_PKCS1_PSS_PADDING, RSA_PSS_SALTLEN_DIGEST } = constants;
  const padding =
    header.alg === 'PS256'
      ? { padding: RSA_PKCS1_PSS_PADDING, saltLength: RSA_PSS_SALTLEN_DIGEST }
      : { padding: RSA_PKCS1_PADDING };
  return `${content}.${sign('sha256', Buffer.from(content), { key, ...padding }).toString('base64url')}`;
}
