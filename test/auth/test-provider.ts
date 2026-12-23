/** An identity provider for tests: keys, signed tokens and the answers of its endpoints. */
import {
  constants,
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
  type X509Certificate,
} from 'node:crypto';
import type { JsonObject } from '../../src/json/index.ts';

/** An answer in the notation of the Go oracle. */
export interface ScriptedAnswer {
  readonly Status: number;
  readonly Headers?: Record<string, string>;
  readonly Body: string;
}

export type Script = Record<string, ScriptedAnswer[]>;

/** A key pair with the algorithm that it signs with. */
export interface SigningKey {
  readonly id: string;
  readonly algorithm: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

const CURVES = new Map([
  ['ES256', 'P-256'],
  ['ES384', 'P-384'],
  ['ES512', 'P-521'],
]);

/** Generates a key for an algorithm. */
export function createKey(id: string, algorithm = 'RS256', modulusLength = 2048): SigningKey {
  const namedCurve = CURVES.get(algorithm);
  let pair: { publicKey: KeyObject; privateKey: KeyObject };
  if (namedCurve !== undefined) pair = generateKeyPairSync('ec', { namedCurve });
  else if (algorithm === 'EdDSA') pair = generateKeyPairSync('ed25519');
  else pair = generateKeyPairSync('rsa', { modulusLength });
  return { id, algorithm, ...pair };
}

const encode = (value: string | Uint8Array): string => Buffer.from(value).toString('base64url');

/** Signs any bytes the way that the algorithm of the key wants. */
export function signBytes(text: string, { algorithm, privateKey }: SigningKey): Buffer {
  const hash = algorithm === 'EdDSA' ? null : `sha${algorithm.slice(2)}`;
  const isPss = algorithm.startsWith('PS');
  return sign(hash, Buffer.from(text), {
    key: privateKey,
    ...(isPss && { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }),
    ...(algorithm.startsWith('ES') && { dsaEncoding: 'ieee-p1363' as const }),
  });
}

/** A token with these claims; `header` replaces fields of the usual one. */
export function createToken(claims: unknown, key: SigningKey, header: JsonObject = {}): string {
  const head = { alg: key.algorithm, kid: key.id, typ: 'JWT', ...header };
  const text = `${encode(JSON.stringify(head))}.${encode(JSON.stringify(claims))}`;
  return `${text}.${encode(signBytes(text, key))}`;
}

/** The public key as a member of a key set. */
export const publicJwk = ({ id, algorithm, publicKey }: SigningKey, more: JsonObject = {}): JsonObject => ({
  ...publicKey.export({ format: 'jwk' }),
  kid: id,
  alg: algorithm,
  use: 'sig',
  ...more,
});

/** The fingerprint of a certificate as it stands in a key set. */
export const thumbprint = (certificate: X509Certificate, hash: string): string =>
  encode(createHash(hash).update(certificate.raw).digest());

const JSON_TYPE = { 'Content-Type': 'application/json' };

/** A successful answer with JSON. */
export const jsonAnswer = (value: unknown): ScriptedAnswer => ({
  Status: 200,
  Headers: JSON_TYPE,
  Body: typeof value === 'string' ? value : JSON.stringify(value),
});

/** What a provider says about itself. */
export const discoveryOf = (issuer: string, more: JsonObject = {}): JsonObject => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/keys`,
  userinfo_endpoint: `${issuer}/userinfo`,
  response_types_supported: ['code', 'id_token'],
  scopes_supported: ['openid', 'email'],
  id_token_signing_alg_values_supported: ['RS256'],
  ...more,
});

/** The usual endpoints of a provider. */
export const scriptOf = (
  issuer: string,
  keys: readonly JsonObject[],
  discovery: JsonObject = {},
): Script => ({
  [`GET ${issuer}/.well-known/openid-configuration`]: [jsonAnswer(discoveryOf(issuer, discovery))],
  [`GET ${issuer}/keys`]: [jsonAnswer({ keys })],
});
