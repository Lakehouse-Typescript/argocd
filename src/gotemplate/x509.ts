/** Private keys and X.509 certificates for sprig's `genPrivateKey`, `genCA` and their relatives. */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import { AddressError, parseAddress } from './ip.ts';
import { quote } from './strconv.ts';
import { toBytes } from './text.ts';
import { GoError } from './values.ts';

type Bytes = Uint8Array;

const TAG = {
  boolean: 0x01,
  integer: 0x02,
  bitString: 0x03,
  octetString: 0x04,
  oid: 0x06,
  utf8String: 0x0c,
  printableString: 0x13,
  utcTime: 0x17,
  generalizedTime: 0x18,
  sequence: 0x30,
  set: 0x31,
} as const;

function encode(tag: number, ...contents: Bytes[]): Bytes {
  const body = Buffer.concat(contents);
  if (body.length < 0x80) return Buffer.concat([Buffer.of(tag, body.length), body]);
  const size = Buffer.from(body.length.toString(16).padStart(8, '0'), 'hex');
  const significant = size.subarray(size.findIndex((byte) => byte !== 0));
  return Buffer.concat([Buffer.of(tag, 0x80 | significant.length), significant, body]);
}

/** An unsigned integer; a leading zero keeps it positive. */
function encodeInteger(bytes: Bytes): Bytes {
  const start = bytes.findIndex((byte) => byte !== 0);
  const digits = start < 0 ? Buffer.of(0) : bytes.subarray(start);
  return encode(TAG.integer, digits[0]! >= 0x80 ? Buffer.of(0) : Buffer.of(), digits);
}

function encodeOid(id: string): Bytes {
  const [first, second, ...rest] = id.split('.').map(Number) as [number, number, ...number[]];
  const out: number[] = [first * 40 + second];
  for (const part of rest) {
    const groups = [part & 0x7f];
    for (let left = part >>> 7; left > 0; left >>>= 7) groups.unshift((left & 0x7f) | 0x80);
    out.push(...groups);
  }
  return encode(TAG.oid, Uint8Array.from(out));
}

function encodeBits(bytes: Bytes, unused = 0): Bytes {
  return encode(TAG.bitString, Buffer.of(unused), bytes);
}

/** Two-digit years up to 2049, four-digit ones after that. */
function encodeTime(milliseconds: number): Bytes {
  const date = new Date(milliseconds);
  const year = date.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) {
    throw new GoError(
      'error creating certificate: asn1: structure error: cannot represent time as GeneralizedTime',
    );
  }
  const digits = `${date.toISOString().replace(/\D/g, '').slice(0, 14)}Z`;
  const isShort = year >= 1950 && year < 2050;
  return encode(isShort ? TAG.utcTime : TAG.generalizedTime, Buffer.from(isShort ? digits.slice(2) : digits));
}

interface Element {
  readonly tag: number;
  readonly body: Bytes;
  /** The element with its tag and length. */
  readonly raw: Bytes;
}

/** Reads the elements of a DER structure that OpenSSL has accepted already. */
function decode(bytes: Bytes): Element[] {
  const out: Element[] = [];
  for (let at = 0; at < bytes.length; ) {
    let length = bytes[at + 1]!;
    let start = at + 2;
    if (length >= 0x80) {
      const count = length & 0x7f;
      length = bytes.subarray(start, start + count).reduce((sum, byte) => sum * 256 + byte, 0);
      start += count;
    }
    const end = start + length;
    out.push({ tag: bytes[at]!, body: bytes.subarray(start, end), raw: bytes.subarray(at, end) });
    at = end;
  }
  return out;
}

function encodePem(type: string, bytes: Bytes): string {
  const lines =
    Buffer.from(bytes)
      .toString('base64')
      .match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${type}-----`, ...lines, `-----END ${type}-----`, ''].join('\n');
}

interface PemBlock {
  readonly type: string;
  readonly bytes: Bytes;
}

/** The first PEM block of a text. */
export function decodePem(text: string): PemBlock | undefined {
  const begin = /(?:^|\n)-----BEGIN ([^\n]*?)-----[ \t\r]*\n/g;
  for (let match = begin.exec(text); match !== null; match = begin.exec(text)) {
    const type = match[1]!;
    const start = begin.lastIndex;
    const end = `\n${text.slice(start)}`.indexOf(`\n-----END ${type}-----`);
    if (end < 0) continue;
    // Headers such as "Proc-Type: 4,ENCRYPTED" come before the data.
    const data = text.slice(start, start + end).replace(/^(?:[^\n:]*:[^\n]*\n)+/, '');
    const digits = data.replace(/[\r\n]/g, '');
    if (/^[A-Za-z0-9+/]*={0,2}$/.test(digits) && digits.length % 4 === 0) {
      return { type, bytes: Buffer.from(digits, 'base64') };
    }
  }
  return undefined;
}

/** A private key with the names Go uses for its kind. */
interface PrivateKey {
  readonly key: KeyObject;
  readonly kind: 'rsa' | 'ec' | 'dsa' | 'ed25519';
}

function wrapKey(key: KeyObject): PrivateKey {
  const kind = key.asymmetricKeyType;
  if (kind === 'rsa' || kind === 'ec' || kind === 'dsa' || kind === 'ed25519') return { key, kind };
  throw new GoError(`x509: PKCS#8 wrapping contained private key with unknown algorithm: ${kind}`);
}

/** `rsa.GenerateKey`. */
export function generateRsaKey(bits: number): PrivateKey {
  return wrapKey(generateKeyPairSync('rsa', { modulusLength: bits }).privateKey);
}

/** The key as the PEM text sprig's `genPrivateKey` gives, or a complaint about the type. */
export function generatePrivateKey(type: string): string {
  switch (type) {
    case '':
    case 'rsa':
      return exportKey(generateRsaKey(4096));
    case 'dsa':
      return exportKey(
        wrapKey(generateKeyPairSync('dsa', { modulusLength: 2048, divisorLength: 256 }).privateKey),
      );
    case 'ecdsa':
      return exportKey(wrapKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey));
    case 'ed25519':
      return exportKey(wrapKey(generateKeyPairSync('ed25519').privateKey));
    default:
      return `Unknown type ${type}`;
  }
}

function exportKey({ key, kind }: PrivateKey): string {
  switch (kind) {
    case 'rsa':
      return encodePem('RSA PRIVATE KEY', key.export({ type: 'pkcs1', format: 'der' }));
    case 'ec':
      return encodePem('EC PRIVATE KEY', key.export({ type: 'sec1', format: 'der' }));
    case 'dsa':
      return encodePem('DSA PRIVATE KEY', encodeDsaKey(key));
    case 'ed25519':
      return encodePem('PRIVATE KEY', key.export({ type: 'pkcs8', format: 'der' }));
  }
}

/** OpenSSL's traditional format: version, p, q, g, y, x. */
function encodeDsaKey(key: KeyObject): Bytes {
  // SEQUENCE { version, SEQUENCE { oid, SEQUENCE { p, q, g } }, OCTET STRING { INTEGER x } }
  const [, algorithm, secret] = decode(decode(key.export({ type: 'pkcs8', format: 'der' }))[0]!.body);
  const parameters = decode(algorithm!.body)[1]!;
  // SEQUENCE { algorithm, BIT STRING { INTEGER y } }
  const [, bits] = decode(decode(createPublicKey(key).export({ type: 'spki', format: 'der' }))[0]!.body);
  return encode(
    TAG.sequence,
    encodeInteger(Buffer.of(0)),
    parameters.body,
    bits!.body.subarray(1),
    secret!.body,
  );
}

/** Rebuilds the PKCS#8 form of a key in OpenSSL's traditional DSA format. */
function decodeDsaKey(bytes: Bytes): KeyObject {
  const [, p, q, g, , x] = decode(decode(bytes)[0]!.body);
  const algorithm = encode(
    TAG.sequence,
    encodeOid('1.2.840.10040.4.1'),
    encode(TAG.sequence, p!.raw, q!.raw, g!.raw),
  );
  const der = encode(TAG.sequence, encodeInteger(Buffer.of(0)), algorithm, encode(TAG.octetString, x!.raw));
  return createPrivateKey({ key: Buffer.from(der), format: 'der', type: 'pkcs8' });
}

/** Parses a private key in PEM format. The reason of a parse failure is OpenSSL's, not Go's. */
export function parsePrivateKey(text: string): PrivateKey {
  const block = decodePem(text);
  if (block === undefined) throw new GoError('no PEM data in input');
  const { type } = block;
  const der = Buffer.from(block.bytes);
  const attempt = (action: string, read: () => KeyObject): PrivateKey => {
    try {
      return wrapKey(read());
    } catch (error) {
      throw new GoError(`${action}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  switch (type) {
    case 'PRIVATE KEY':
      return attempt('decoding PEM as PKCS#8', () =>
        createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }),
      );
    case 'RSA PRIVATE KEY':
      return attempt('parsing RSA private key from PEM', () =>
        createPrivateKey({ key: der, format: 'der', type: 'pkcs1' }),
      );
    case 'EC PRIVATE KEY':
      return attempt('parsing EC private key from PEM', () =>
        createPrivateKey({ key: der, format: 'der', type: 'sec1' }),
      );
    case 'DSA PRIVATE KEY':
      return attempt('parsing DSA private key from PEM', () => decodeDsaKey(der));
    default:
      if (type.endsWith(' PRIVATE KEY')) throw new GoError(`invalid private key type ${type}`);
      throw new GoError(`no private key data in PEM block of type ${type}`);
  }
}

/** The certificate in a PEM text. `purpose` names it in errors. */
function parseCertificate(text: string, purpose: string): X509Certificate {
  const block = decodePem(text);
  if (block === undefined) throw new GoError('unable to decode certificate');
  try {
    return new X509Certificate(block.bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GoError(`error parsing certificate: ${purpose}.Bytes: ${reason}`);
  }
}

/** A certificate and its key in PEM format. */
export interface KeyPair {
  readonly cert: string;
  readonly key: string;
}

/** `buildCustomCert`: checks a certificate and a key that the caller has. */
export function checkKeyPair(pair: KeyPair): void {
  parseCertificate(pair.cert, 'decodedCert');
  try {
    parsePrivateKey(pair.key);
  } catch (error) {
    if (error instanceof GoError) throw new GoError(`error parsing private key: ${error.message}`);
    throw error;
  }
}

/** What a new certificate says. */
export interface CertificateRequest {
  readonly commonName: string;
  readonly addresses: readonly string[];
  readonly dnsNames: readonly string[];
  /** Start and end in milliseconds since 1970. */
  readonly notBefore: number;
  readonly notAfter: number;
  /** A certificate that may sign others. */
  readonly isAuthority: boolean;
}

const EXTENSION = {
  subjectKeyId: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyId: '2.5.29.35',
  extendedKeyUsage: '2.5.29.37',
} as const;

const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

function encodeExtension(id: string, value: Bytes, isCritical = false): Bytes {
  const critical = isCritical ? encode(TAG.boolean, Buffer.of(0xff)) : Buffer.of();
  return encode(TAG.sequence, encodeOid(id), critical, encode(TAG.octetString, value));
}

function encodeName(commonName: string): Bytes {
  if (commonName === '') return encode(TAG.sequence);
  const isPrintable = /^[A-Za-z0-9 '()+,\-./:=?]*$/.test(commonName);
  const text = encode(isPrintable ? TAG.printableString : TAG.utf8String, toBytes(commonName));
  return encode(TAG.sequence, encode(TAG.set, encode(TAG.sequence, encodeOid('2.5.4.3'), text)));
}

/** `net.ParseIP`; an IPv4 address in IPv6 notation counts as IPv4. */
function encodeAddress(text: string): Bytes {
  try {
    const { bytes, hasZone } = parseAddress(text);
    if (!hasZone) {
      const isMapped =
        bytes.length === 16 && bytes.every((byte, i) => i >= 12 || byte === (i < 10 ? 0 : 0xff));
      return Uint8Array.from(isMapped ? bytes.slice(12) : bytes);
    }
  } catch (error) {
    if (!(error instanceof AddressError)) throw error;
  }
  throw new GoError(`error parsing ip: ${text}`);
}

function encodeDnsName(name: string): Bytes {
  if (/[^\0-\x7f]/.test(name)) {
    throw new GoError(`error creating certificate: x509: ${quote(name)} cannot be encoded as an IA5String`);
  }
  return encode(0x82, Buffer.from(name, 'latin1'));
}

function signatureAlgorithm({ key, kind }: PrivateKey): { hash: string | null; identifier: Bytes } {
  const ecdsa = (hash: string, id: string) => ({ hash, identifier: encode(TAG.sequence, encodeOid(id)) });
  switch (kind) {
    case 'rsa':
      return {
        hash: 'sha256',
        identifier: encode(TAG.sequence, encodeOid('1.2.840.113549.1.1.11'), Buffer.of(5, 0)),
      };
    case 'ed25519':
      return { hash: null, identifier: encode(TAG.sequence, encodeOid('1.3.101.112')) };
    case 'ec':
      switch (key.asymmetricKeyDetails?.namedCurve) {
        case 'secp224r1':
        case 'prime256v1':
          return ecdsa('sha256', '1.2.840.10045.4.3.2');
        case 'secp384r1':
          return ecdsa('sha384', '1.2.840.10045.4.3.3');
        case 'secp521r1':
          return ecdsa('sha512', '1.2.840.10045.4.3.4');
        default:
          throw new GoError('error creating certificate: x509: unsupported elliptic curve');
      }
    case 'dsa':
      throw new GoError(
        'error creating certificate: x509: certificate private key does not implement crypto.Signer',
      );
  }
}

/** The certificate that signs another one. */
export interface Issuer {
  readonly certificate: X509Certificate;
  readonly key: PrivateKey;
}

/** Reads the certificate and key of an authority. */
export function parseIssuer(pair: KeyPair): Issuer {
  const certificate = parseCertificate(pair.cert, 'decodedSignerCert');
  try {
    return { certificate, key: parsePrivateKey(pair.key) };
  } catch (error) {
    if (error instanceof GoError) throw new GoError(`error parsing private key: ${error.message}`);
    throw error;
  }
}

/** The subject and the key identifier of a certificate. */
function describeIssuer({ certificate, key }: Issuer): { name: Bytes; keyId: Bytes | undefined } {
  if (!certificate.checkPrivateKey(key.key)) {
    throw new GoError(
      "error creating certificate: x509: provided PrivateKey doesn't match parent's PublicKey",
    );
  }
  const fields = decode(decode(decode(certificate.raw)[0]!.body)[0]!.body);
  // The version in front is optional; the subject is the fifth field after it.
  const name = fields[fields[0]!.tag === 0xa0 ? 5 : 4]!.raw;
  const extensions = fields.find((field) => field.tag === 0xa3);
  const id = encodeOid(EXTENSION.subjectKeyId);
  for (const extension of extensions === undefined ? [] : decode(decode(extensions.body)[0]!.body)) {
    const parts = decode(extension.body);
    if (Buffer.compare(parts[0]!.raw, id) === 0) return { name, keyId: decode(parts.at(-1)!.body)[0]!.body };
  }
  return { name, keyId: undefined };
}

/** Creates a certificate for `key`, signed by `issuer` or by the key itself. */
export function createCertificate(request: CertificateRequest, key: PrivateKey, issuer?: Issuer): KeyPair {
  const subjectAltNames = [...request.dnsNames.map(encodeDnsName)];
  for (const address of request.addresses) subjectAltNames.push(encode(0x87, encodeAddress(address)));

  const signer = issuer?.key ?? key;
  const { hash, identifier } = signatureAlgorithm(signer);
  const subject = encodeName(request.commonName);
  const { name, keyId } = issuer === undefined ? { name: subject, keyId: undefined } : describeIssuer(issuer);
  const publicKey = createPublicKey(key.key).export({ type: 'spki', format: 'der' });

  const { isAuthority } = request;
  const extensions = [
    // Digital signature and key encipherment; an authority also signs certificates.
    encodeExtension(
      EXTENSION.keyUsage,
      isAuthority ? encodeBits(Buffer.of(0xa4), 2) : encodeBits(Buffer.of(0xa0), 5),
      true,
    ),
    encodeExtension(
      EXTENSION.extendedKeyUsage,
      encode(TAG.sequence, encodeOid(SERVER_AUTH), encodeOid(CLIENT_AUTH)),
    ),
    encodeExtension(
      EXTENSION.basicConstraints,
      encode(TAG.sequence, isAuthority ? encode(TAG.boolean, Buffer.of(0xff)) : Buffer.of()),
      true,
    ),
  ];
  if (isAuthority) {
    const bits = decode(decode(publicKey)[0]!.body)[1]!.body.subarray(1);
    const id = createHash('sha256').update(bits).digest().subarray(0, 20);
    extensions.push(encodeExtension(EXTENSION.subjectKeyId, encode(TAG.octetString, id)));
  }
  if (keyId !== undefined && keyId.length > 0 && Buffer.compare(name, subject) !== 0) {
    extensions.push(encodeExtension(EXTENSION.authorityKeyId, encode(TAG.sequence, encode(0x80, keyId))));
  }
  if (subjectAltNames.length > 0) {
    const isCritical = request.commonName === '';
    extensions.push(
      encodeExtension(EXTENSION.subjectAltName, encode(TAG.sequence, ...subjectAltNames), isCritical),
    );
  }

  const contents = encode(
    TAG.sequence,
    encode(0xa0, encodeInteger(Buffer.of(2))),
    encodeInteger(randomBytes(16)),
    identifier,
    name,
    encode(TAG.sequence, encodeTime(request.notBefore), encodeTime(request.notAfter)),
    subject,
    publicKey,
    encode(0xa3, encode(TAG.sequence, ...extensions)),
  );
  const signature = sign(hash, contents, signer.key);
  const certificate = encode(TAG.sequence, contents, identifier, encodeBits(signature));
  return { cert: encodePem('CERTIFICATE', certificate), key: exportKey(key) };
}
