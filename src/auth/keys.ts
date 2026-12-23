/** The public keys of an OpenID Connect provider, and signatures made with them. */
import { constants, createHash, createPublicKey, type KeyObject, verify, X509Certificate } from 'node:crypto';
import { ArgoError } from '../errors.ts';
import {
  anything,
  decodeJson,
  decodeValue,
  list,
  type Read,
  type Shape,
  strictText,
  struct,
} from '../settings/go-decode.ts';
import { decodeBase64Url } from './base64url.ts';

/** How a signature is made: the kind of key, the curve for elliptic ones, and the hash. */
interface Algorithm {
  readonly type: 'RSA' | 'EC' | 'OKP';
  readonly hash: string | null;
  readonly curve?: string;
  readonly isPss?: boolean;
}

/** All algorithms that tokens of a provider can have. Neither `none` nor any with a shared key is among them. */
const ALGORITHMS: ReadonlyMap<string, Algorithm> = new Map([
  ['RS256', { type: 'RSA', hash: 'sha256' }],
  ['RS384', { type: 'RSA', hash: 'sha384' }],
  ['RS512', { type: 'RSA', hash: 'sha512' }],
  ['PS256', { type: 'RSA', hash: 'sha256', isPss: true }],
  ['PS384', { type: 'RSA', hash: 'sha384', isPss: true }],
  ['PS512', { type: 'RSA', hash: 'sha512', isPss: true }],
  ['ES256', { type: 'EC', hash: 'sha256', curve: 'P-256' }],
  ['ES384', { type: 'EC', hash: 'sha384', curve: 'P-384' }],
  ['ES512', { type: 'EC', hash: 'sha512', curve: 'P-521' }],
  ['EdDSA', { type: 'OKP', hash: null }],
]);

/** Bytes of a coordinate by curve. */
const CURVE_SIZES = new Map([
  ['P-256', 32],
  ['P-384', 48],
  ['P-521', 66],
]);

/** True for an algorithm that a provider may sign tokens with. */
export const isSupportedAlgorithm = (name: string): boolean => ALGORITHMS.has(name);

/** A public key that can check signatures. */
export interface VerificationKey {
  readonly id: string;
  readonly type: Algorithm['type'];
  /** Name of the curve; empty for keys without one. */
  readonly curve: string;
  readonly key: KeyObject;
}

/** True when the key made the signature with this algorithm. */
export function hasSigned(
  { type, curve, key }: VerificationKey,
  algorithmName: string,
  signedText: string,
  signature: Uint8Array,
): boolean {
  const algorithm = ALGORITHMS.get(algorithmName);
  if (algorithm === undefined || algorithm.type !== type) return false;
  if (algorithm.curve !== undefined && algorithm.curve !== curve) return false;
  const padding = algorithm.isPss
    ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_AUTO }
    : {};
  const options = { key, ...padding, ...(type === 'EC' && { dsaEncoding: 'ieee-p1363' as const }) };
  try {
    return verify(algorithm.hash, Buffer.from(signedText), options, signature);
  } catch {
    // OpenSSL reports some malformed signatures as errors.
    return false;
  }
}

const JWK_FIELDS = {
  kty: strictText,
  kid: strictText,
  crv: strictText,
  k: strictText,
  x: strictText,
  y: strictText,
  n: strictText,
  e: strictText,
  d: strictText,
  x5c: list(strictText),
  x5t: strictText,
  'x5t#S256': strictText,
};

const JWK = struct('jose.rawJSONWebKey', JWK_FIELDS);

type Jwk = Read<typeof JWK>;

const invalid = (problem: string): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', `go-jose/go-jose: ${problem}`);

/**
 * Reads a JSON Web Key Set. Keys of kinds that cannot check signatures of tokens are left out. Throws
 * INVALID_ARGUMENT when any other key is broken, as the original then does not trust the whole set.
 */
export function parseKeySet(json: string): VerificationKey[] {
  const keys = decodeJson(json, KEY_SET)?.keys ?? [];
  return keys.flatMap((value) => {
    const algorithm = decodeValue(value, ONLY_ALGORITHM)?.alg ?? '';
    // For example ES256K, which some providers offer next to usual keys.
    if (algorithm !== '' && !isSupportedAlgorithm(algorithm)) return [];
    // Unlike elsewhere, the names of these fields must be exact.
    const fields = Object.entries(value ?? {}).filter(([name]) => Object.hasOwn(JWK_FIELDS, name));
    const key = readKey(decodeValue(Object.fromEntries(fields), JWK) ?? {});
    return key === undefined ? [] : [key];
  });
}

const RAW: Shape<unknown> = { ...anything, type: 'jsontext.Value' };

const KEY_SET = struct('struct { Keys []jsontext.Value "json:\\"keys\\"" }', { keys: list(RAW) });

const ONLY_ALGORITHM = struct('struct { Alg string "json:\\"alg\\"" }', { alg: strictText });

function readKey(jwk: Jwk): VerificationKey | undefined {
  const certificates = (jwk.x5c ?? []).map(readCertificate);
  const read = READERS.get(jwk.kty ?? '');
  if (read === undefined) {
    if (!jwk.kty) throw invalid('missing json web key type');
    return undefined;
  }
  const key = read(jwk);
  if (key === undefined) return undefined;
  checkCertificates(jwk, key, certificates);
  return { id: jwk.kid ?? '', type: jwk.kty as Algorithm['type'], curve: jwk.crv ?? '', key };
}

/** Readers return nothing for keys that are valid but can never check a signature. */
const READERS: ReadonlyMap<string, (jwk: Jwk) => KeyObject | undefined> = new Map([
  ['RSA', readRsaKey],
  ['EC', readEcKey],
  ['OKP', readEdwardsKey],
  ['oct', readSharedKey],
]);

/** Shared keys are of no use, but must be complete. */
function readSharedKey(jwk: Jwk): undefined {
  if (jwk.k === undefined) throw invalid('invalid OCT (symmetric) key, missing k value');
  decodeBase64Url(jwk.k);
}

/** Bits of the modulus. Shorter keys are not safe, and longer ones make checks slow. */
const MIN_MODULUS = 1024;
const MAX_MODULUS = 4096;

function readRsaKey({ n, e, d }: Jwk): KeyObject | undefined {
  if (n === undefined || e === undefined) throw invalid('invalid RSA key, missing n/e values');
  const modulus = toInteger(decodeBase64Url(n));
  const exponent = toInteger(decodeBase64Url(e));
  const bits = modulus.toString(2).length;
  if (bits > MAX_MODULUS) throw invalid('invalid RSA key, modulus too large');
  if (exponent < 2n || exponent >= 1n << 63n) throw invalid('invalid RSA key, bad e value');
  const isUsable = bits >= MIN_MODULUS && modulus % 2n === 1n && exponent % 2n === 1n && exponent < 1n << 31n;
  if (!isUsable || d !== undefined) return undefined;
  return createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: toBase64Url(n), e: toBase64Url(e) } });
}

const toInteger = (bytes: Buffer): bigint => BigInt(`0x${bytes.toString('hex') || '0'}`);

/** Without line breaks, which only the original reads. */
const toBase64Url = (text: string): string => decodeBase64Url(text).toString('base64url');

function readEcKey({ crv = '', x, y, d }: Jwk): KeyObject | undefined {
  const size = CURVE_SIZES.get(crv);
  if (size === undefined) throw invalid(`unsupported elliptic curve '${crv}'`);
  if (x === undefined || y === undefined) throw invalid('invalid EC key, missing x/y values');
  if (decodeBase64Url(x).length !== size) throw invalid('invalid EC public key, wrong length for x');
  if (decodeBase64Url(y).length !== size) throw invalid('invalid EC public key, wrong length for y');
  try {
    const key = createPublicKey({
      format: 'jwk',
      key: { kty: 'EC', crv, x: toBase64Url(x), y: toBase64Url(y) },
    });
    return d === undefined ? key : undefined;
  } catch {
    throw invalid('invalid EC key, X/Y are not on declared curve');
  }
}

/** Points of low order: signatures for them can be made without a private key. The sign bit is left out. */
const WEAK_POINTS = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);

function readEdwardsKey({ crv, x, d }: Jwk): KeyObject | undefined {
  if (crv !== 'Ed25519') return undefined;
  if (x === undefined) throw invalid('invalid Ed key, missing x value');
  const point = decodeBase64Url(x);
  if (point.length !== 32) throw invalid('invalid Ed25519 public key, wrong length for x');
  const unsigned = Buffer.from(point);
  unsigned[31] = (unsigned[31] ?? 0) & 0x7f;
  if (WEAK_POINTS.has(unsigned.toString('hex'))) throw invalid('invalid Ed25519 public key, low-order point');
  if (d !== undefined) return undefined;
  return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv, x: toBase64Url(x) } });
}

function readCertificate(base64: string): X509Certificate {
  try {
    return new X509Certificate(Buffer.from(base64, 'base64'));
  } catch {
    throw invalid('failed to unmarshal x5c field: x509: malformed certificate');
  }
}

/** A certificate that comes with a key must be for that key, and match its fingerprints. */
function checkCertificates(jwk: Jwk, key: KeyObject, [leaf]: readonly X509Certificate[]): void {
  if (leaf && !leaf.publicKey.equals(key))
    throw invalid('invalid JWK, public keys in key and x5c fields do not match');
  for (const [field, hash, size] of [
    ['x5t', 'sha1', 20],
    ['x5t#S256', 'sha256', 32],
  ] as const) {
    let fingerprint = decodeBase64Url(jwk[field] ?? '');
    // Some providers encode the hexadecimal form.
    if (fingerprint.length === 2 * size) fingerprint = Buffer.from(fingerprint.toString('latin1'), 'hex');
    if (fingerprint.length === 0) continue;
    if (fingerprint.length !== size) throw invalid(`invalid JWK, ${field} header is of incorrect size`);
    if (leaf && !createHash(hash).update(leaf.raw).digest().equals(fingerprint))
      throw invalid(`invalid JWK, x5c thumbprint does not match ${field} value`);
  }
}
