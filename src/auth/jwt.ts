/** JSON web tokens: taking them apart, and those that Argo CD signs itself. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ArgoError, errorMessage } from '../errors.ts';
import { own, stringifyJson } from '../json/index.ts';
import { anything, decodeJson, mapOf } from '../settings/go-decode.ts';
import { decodeBase64Url } from './base64url.ts';
import type { Claims } from './claims.ts';

/** Longest token that is looked at. Cookies and headers cannot hold more. */
const MAX_LENGTH = 1024 * 1024;

/** Hashes of the algorithms with a shared key. */
const HMAC_HASHES = new Map([
  ['HS256', 'sha256'],
  ['HS384', 'sha384'],
  ['HS512', 'sha512'],
]);

/** The algorithms that the parser of the original knows. `none` is among them, but never accepted. */
const KNOWN_ALGORITHMS = new Set([
  ...HMAC_HASHES.keys(),
  ...['RS', 'PS', 'ES'].flatMap((family) => ['256', '384', '512'].map((size) => family + size)),
  'EdDSA',
  'none',
]);

/** A token in parts. Nothing in it was checked. */
export interface UnverifiedToken {
  readonly algorithm: string;
  readonly header: Claims;
  readonly claims: Claims;
  /** What the signature is for. */
  readonly signedText: string;
  readonly signature: Buffer;
}

const malformed = (what: string): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', `token is malformed: ${what}`);

function part<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw malformed(`${what}: ${errorMessage(error)}`);
  }
}

const HEADER = mapOf(anything);
const CLAIMS = { ...HEADER, type: 'jwt.MapClaims' };

/** `null` reads as an object without entries. */
const readObject = (json: Buffer, shape: typeof HEADER): Claims =>
  Object.fromEntries(decodeJson(json.toString('utf8'), shape) ?? []);

/** Takes a token apart without checking its signature. Throws INVALID_ARGUMENT when it is not one. */
export function parseUnverified(token: string): UnverifiedToken {
  const parts = token.length > MAX_LENGTH ? [] : token.split('.', 4);
  const [head = '', body = '', tail = ''] = parts;
  if (parts.length !== 3) throw malformed('token contains an invalid number of segments');
  const headerBytes = part('could not base64 decode header', () => decodeBase64Url(head));
  const header = part('could not JSON decode header', () => readObject(headerBytes, HEADER));
  const claimBytes = part('could not base64 decode claim', () => decodeBase64Url(body));
  const claims = part('could not JSON decode claim', () => readObject(claimBytes, CLAIMS));
  const algorithm = own(header, 'alg');
  if (typeof algorithm !== 'string')
    throw new ArgoError('INVALID_ARGUMENT', 'token is unverifiable: signing method (alg) is unspecified');
  if (!KNOWN_ALGORITHMS.has(algorithm))
    throw new ArgoError('INVALID_ARGUMENT', 'token is unverifiable: signing method (alg) is unavailable');
  const signature = part('could not base64 decode signature', () => decodeBase64Url(tail));
  return { algorithm, header, claims, signedText: `${head}.${body}`, signature };
}

const hmac = (hash: string, key: Uint8Array, text: string): Buffer =>
  createHmac(hash, key).update(text).digest();

const encode = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

/** The claims of a token that Argo CD issues. */
export interface OwnClaims {
  readonly subject: string;
  /** Seconds since 1970. */
  readonly issuedAt: number;
  /** Seconds since 1970; the token never expires without it. */
  readonly expiresAt?: number;
  readonly id?: string;
}

/** The issuer of tokens that Argo CD signs itself. */
export const ISSUER = 'argocd';

/** Signs a token with HS256. The result is byte for byte that of the original. */
export function signToken({ subject, issuedAt, expiresAt, id }: OwnClaims, key: Uint8Array): string {
  const claims = [
    ['iss', ISSUER],
    ['sub', subject || undefined],
    ['exp', expiresAt],
    ['nbf', issuedAt],
    ['iat', issuedAt],
    ['jti', id || undefined],
  ].filter(([, value]) => value !== undefined);
  const body = claims.map(([name, value]) => `"${name}":${stringifyJson(value)}`).join(',');
  const text = `${encode('{"alg":"HS256","typ":"JWT"}')}.${encode(`{${body}}`)}`;
  return `${text}.${encode(hmac('sha256', key, text))}`;
}

const unauthenticated = (message: string): ArgoError => new ArgoError('UNAUTHENTICATED', message);

/**
 * The claims of a token that Argo CD signed itself. Throws INVALID_ARGUMENT when it is not a token and UNAUTHENTICATED
 * when the signature or the time is wrong, both with the messages of the original.
 */
export function verifyOwnToken(token: string, key: Uint8Array, now = Date.now()): Claims {
  const { algorithm, claims, signedText, signature } = parseUnverified(token);
  const hash = HMAC_HASHES.get(algorithm);
  // Without this check somebody could sign with a public key as the shared one.
  if (hash === undefined)
    throw unauthenticated(
      `token is unverifiable: error while executing keyfunc: unexpected signing method: ${algorithm}`,
    );
  const expected = hmac(hash, key, signedText);
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected))
    throw unauthenticated('token signature is invalid: signature is invalid');
  const problems = [
    timeProblem(claims, 'exp', (time) => (now < time ? undefined : 'token is expired')),
    timeProblem(claims, 'nbf', (time) => (now >= time ? undefined : 'token is not valid yet')),
  ].filter((problem) => problem !== undefined);
  if (problems.length > 0) throw unauthenticated(`token has invalid claims: ${problems.join(', ')}`);
  return claims;
}

/** Checks a claim with a time, which gets passed in milliseconds. Zero counts as missing. */
function timeProblem(
  claims: Claims,
  name: string,
  check: (time: number) => string | undefined,
): string | undefined {
  const value = own(claims, name);
  if (value === undefined || value === 0) return undefined;
  if (typeof value !== 'number' && typeof value !== 'bigint')
    return `invalid type for claim: ${name} is invalid`;
  return check(Math.floor(Number(value)) * 1000);
}
