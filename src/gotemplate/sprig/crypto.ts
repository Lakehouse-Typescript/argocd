/**
 * Sprig's cryptographic functions. Generating keys and hashing passwords is slow on purpose, so each call takes a
 * large part of the step budget.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import { genSaltSync, hashSync } from 'bcryptjs';
import type { CallContext } from '../context.ts';
import { sprintf } from '../fmt.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { fromBytes, toBytes } from '../text.ts';
import { GoError, GoObject, type GoSlice, GoStruct, type Value } from '../values.ts';
import {
  type CertificateRequest,
  checkKeyPair,
  createCertificate,
  generatePrivateKey,
  generateRsaKey,
  type KeyPair,
  parseIssuer,
  parsePrivateKey,
} from '../x509.ts';
import { decodeBase64 } from './encoding.ts';

/** Steps for work of about a tenth of a second. */
const EXPENSIVE = 50_000;

function hash(algorithm: string) {
  return defineFunction('string -> string', (_, text) =>
    createHash(algorithm).update(toBytes(text)).digest('hex'),
  );
}

function adler32(_: CallContext, text: string): string {
  let a = 1;
  let b = 0;
  for (const byte of toBytes(text)) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return String(b * 65536 + a);
}

function bcrypt({ budget }: CallContext, password: string): string {
  budget.spend(EXPENSIVE);
  if (toBytes(password).length > 72) {
    return 'failed to encrypt string with bcrypt: bcrypt: password length exceeds 72 bytes';
  }
  return hashSync(password, genSaltSync(10).replace(/^\$2.\$/, '$2a$$'));
}

function htpasswd(context: CallContext, user: string, password: string): string {
  return user.includes(':') ? `invalid username: ${user}` : `${user}:${bcrypt(context, password)}`;
}

/** The templates of masterpassword.app; `x` stands for any character, `n` for a digit and so on. */
const PASSWORD_TEMPLATES: ReadonlyMap<string, readonly string[]> = new Map([
  ['maximum', ['anoxxxxxxxxxxxxxxxxx', 'axxxxxxxxxxxxxxxxxno']],
  [
    'long',
    [
      ...['CvcvnoCvcvCvcv', 'CvcvCvcvnoCvcv', 'CvcvCvcvCvcvno', 'CvccnoCvcvCvcv', 'CvccCvcvnoCvcv'],
      ...['CvccCvcvCvcvno', 'CvcvnoCvccCvcv', 'CvcvCvccnoCvcv', 'CvcvCvccCvcvno', 'CvcvnoCvcvCvcc'],
      ...['CvcvCvcvnoCvcc', 'CvcvCvcvCvccno', 'CvccnoCvccCvcv', 'CvccCvccnoCvcv', 'CvccCvccCvcvno'],
      ...['CvcvnoCvccCvcc', 'CvcvCvccnoCvcc', 'CvcvCvccCvccno', 'CvccnoCvcvCvcc', 'CvccCvcvnoCvcc'],
      'CvccCvcvCvccno',
    ],
  ],
  ['medium', ['CvcnoCvc', 'CvcCvcno']],
  ['short', ['Cvcn']],
  ['basic', ['aaanaaan', 'aannaaan', 'aaannaaa']],
  ['pin', ['nnnn']],
]);

const PASSWORD_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ['V', 'AEIOU'],
  ['C', 'BCDFGHJKLMNPQRSTVWXYZ'],
  ['v', 'aeiou'],
  ['c', 'bcdfghjklmnpqrstvwxyz'],
  ['A', 'AEIOUBCDFGHJKLMNPQRSTVWXYZ'],
  ['a', 'AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz'],
  ['n', '0123456789'],
  ['o', "@&%?,=[]_:-+*$#!'^~;()/."],
  ['x', 'AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789!@#$%^&*()'],
]);

function derivePassword(
  { budget }: CallContext,
  counter: bigint,
  type: string,
  password: string,
  user: string,
  site: string,
): string {
  const templates = PASSWORD_TEMPLATES.get(type);
  if (templates === undefined) return `cannot find password template ${type}`;
  budget.spend(EXPENSIVE);
  const uint32 = (value: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
  };
  /** The seed text, then the length of a name and the name. */
  const scoped = (name: string): Buffer => {
    const bytes = toBytes(name);
    return Buffer.concat([Buffer.from('com.lyndir.masterpassword'), uint32(bytes.length), bytes]);
  };
  const key = scryptSync(toBytes(password), scoped(user), 64, {
    N: 32768,
    r: 8,
    p: 2,
    maxmem: 64 * 1024 * 1024,
  });
  const seed = createHmac('sha256', key)
    .update(scoped(site))
    .update(uint32(Number(counter)))
    .digest();
  const template = templates[seed[0]! % templates.length]!;
  return [...template]
    .map((element, i) => {
      const characters = PASSWORD_CHARACTERS.get(element)!;
      return characters[seed[i + 1]! % characters.length];
    })
    .join('');
}

/** The first 32 bytes of the password, filled up with zeros. */
function aesKey(password: string): Buffer {
  const key = Buffer.alloc(32);
  key.set(toBytes(password).subarray(0, 32));
  return key;
}

function encryptAes(_: CallContext, password: string, text: string): string {
  if (text === '') return '';
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', aesKey(password), iv);
  return Buffer.concat([iv, cipher.update(toBytes(text)), cipher.final()]).toString('base64');
}

function decryptAes(_: CallContext, password: string, encrypted: string): string {
  if (encrypted === '') return '';
  const data = decodeBase64(encrypted);
  if (data.length < 16) {
    const capacity = Math.floor(toBytes(encrypted).length / 4) * 3;
    throw new GoError(`runtime error: slice bounds out of range [:16] with capacity ${capacity}`);
  }
  if (data.length % 16 !== 0) throw new GoError('crypto/cipher: input not full blocks');
  if (data.length === 16) throw new GoError('runtime error: index out of range [-1]');
  const decipher = createDecipheriv('aes-256-cbc', aesKey(password), data.subarray(0, 16));
  decipher.setAutoPadding(false);
  const text = Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
  const end = text.length - text.at(-1)!;
  if (end < 0) throw new GoError(`runtime error: slice bounds out of range [:${end}]`);
  return fromBytes(text.subarray(0, end));
}

const CERTIFICATE = 'sprig.certificate';

function toCertificate({ cert, key }: KeyPair): GoStruct {
  return new GoStruct(CERTIFICATE, [
    { name: 'Cert', type: 'string', value: cert },
    { name: 'Key', type: 'string', value: key },
  ]);
}

function fromCertificate(value: Value): KeyPair {
  const fields = value instanceof GoObject ? value.fields() : [];
  const read = (name: string): string => {
    const field = fields.find((f) => f.name === name)?.value;
    return typeof field === 'string' ? field : '';
  };
  return { cert: read('Cert'), key: read('Key') };
}

function describe(
  { budget, now }: CallContext,
  commonName: string,
  addresses: GoSlice | undefined,
  dnsNames: GoSlice | undefined,
  days: bigint,
  isAuthority = false,
): CertificateRequest {
  const texts = (list: GoSlice | undefined, complaint: (value: Value) => string): string[] =>
    (list?.toArray() ?? []).map((item) => {
      if (typeof item !== 'string') throw new GoError(complaint(item));
      return item;
    });
  const start = now();
  const length = BigInt.asIntN(64, days * 86_400_000_000_000n);
  return {
    commonName,
    addresses: texts(addresses, (ip) => sprintf(budget, 'error parsing ip: %v is not a string', [ip])),
    dnsNames: texts(dnsNames, (dns) =>
      sprintf(budget, 'error processing alternate dns name: %v is not a string', [dns]),
    ),
    notBefore: Number(start / 1_000_000n),
    notAfter: Number((start + length) / 1_000_000n),
    isAuthority,
  };
}

/** The key given as PEM text, or a new one. */
function certificateKey({ budget }: CallContext, pem?: string): ReturnType<typeof parsePrivateKey> {
  budget.spend(EXPENSIVE);
  if (pem === undefined) return generateRsaKey(2048);
  try {
    return parsePrivateKey(pem);
  } catch (error) {
    if (error instanceof GoError) throw new GoError(`parsing private key: ${error.message}`);
    throw error;
  }
}

function generateAuthority(context: CallContext, name: string, days: bigint, pem?: string): GoStruct {
  const key = certificateKey(context, pem);
  return toCertificate(createCertificate(describe(context, name, undefined, undefined, days, true), key));
}

function generateSelfSigned(
  context: CallContext,
  name: string,
  addresses: GoSlice,
  dnsNames: GoSlice,
  days: bigint,
  pem?: string,
): GoStruct {
  const key = certificateKey(context, pem);
  return toCertificate(createCertificate(describe(context, name, addresses, dnsNames, days), key));
}

function generateSigned(
  context: CallContext,
  name: string,
  addresses: GoSlice,
  dnsNames: GoSlice,
  days: bigint,
  authority: Value,
  pem?: string,
): GoStruct {
  const key = certificateKey(context, pem);
  const issuer = parseIssuer(fromCertificate(authority));
  return toCertificate(createCertificate(describe(context, name, addresses, dnsNames, days), key, issuer));
}

function buildCustom(_: CallContext, certificate: string, key: string): GoStruct {
  const read = (text: string, what: string): string => {
    try {
      return fromBytes(decodeBase64(text));
    } catch (error) {
      if (error instanceof GoError) throw new GoError(`unable to decode base64 ${what}`);
      throw error;
    }
  };
  const pair = { cert: read(certificate, 'certificate'), key: read(key, 'private key') };
  checkKeyPair(pair);
  return toCertificate(pair);
}

function randomBase64({ budget }: CallContext, count: bigint): string {
  if (count < 0n) throw new GoError('runtime error: makeslice: len out of range');
  budget.text(Number(count) * 2);
  return randomBytes(Number(count)).toString('base64');
}

function privateKey({ budget }: CallContext, type: string): string {
  // A 4096-bit RSA key and DSA parameters take a second or more.
  budget.spend(type === 'ecdsa' || type === 'ed25519' ? EXPENSIVE / 50 : EXPENSIVE * 5);
  return generatePrivateKey(type);
}

/** The cryptographic functions by name. */
export const CRYPTO: FunctionMap = new Map([
  ['sha1sum', hash('sha1')],
  ['sha256sum', hash('sha256')],
  ['sha512sum', hash('sha512')],
  ['adler32sum', defineFunction('string -> string', adler32)],
  ['bcrypt', defineFunction('string -> string', bcrypt)],
  ['htpasswd', defineFunction('string, string -> string', htpasswd)],
  ['derivePassword', defineFunction('uint32, string, string, string, string -> string', derivePassword)],
  ['randBytes', defineFunction('int -> string', randomBase64)],
  ['uuidv4', defineFunction(' -> string', () => randomUUID())],
  ['encryptAES', defineFunction('string, string -> string', encryptAes)],
  ['decryptAES', defineFunction('string, string -> string', decryptAes)],
  ['genPrivateKey', defineFunction('string -> string', privateKey)],
  ['buildCustomCert', defineFunction('string, string -> sprig.certificate', buildCustom)],
  [
    'genCA',
    defineFunction('string, int -> sprig.certificate', (context, name, days) =>
      generateAuthority(context, name, days),
    ),
  ],
  ['genCAWithKey', defineFunction('string, int, string -> sprig.certificate', generateAuthority)],
  [
    'genSelfSignedCert',
    defineFunction('string, list, list, int -> sprig.certificate', (context, name, ips, dns, days) =>
      generateSelfSigned(context, name, ips, dns, days),
    ),
  ],
  [
    'genSelfSignedCertWithKey',
    defineFunction('string, list, list, int, string -> sprig.certificate', generateSelfSigned),
  ],
  [
    'genSignedCert',
    defineFunction(
      'string, list, list, int, sprig.certificate -> sprig.certificate',
      (context, name, ips, dns, days, ca) => generateSigned(context, name, ips, dns, days, ca),
    ),
  ],
  [
    'genSignedCertWithKey',
    defineFunction('string, list, list, int, sprig.certificate, string -> sprig.certificate', generateSigned),
  ],
]);
