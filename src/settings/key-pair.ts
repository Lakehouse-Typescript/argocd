/** TLS certificates of servers with their private keys: reading them and creating self-signed ones. */
import {
  createHash,
  createPrivateKey,
  generateKeyPair,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { ArgoError } from '../errors.ts';

/** A certificate with its chain and its private key, both as PEM. */
export interface KeyPair {
  readonly certificate: string;
  readonly privateKey: string;
}

const PEM_BLOCK = /^-----BEGIN ([A-Z0-9 ]+)-----\r?\n([\s\S]*?)^-----END \1-----[ \t]*\r?$/gm;

const blocksOf = (pem: string): { type: string; pem: string }[] =>
  [...pem.matchAll(PEM_BLOCK)].map(([block, type = '']) => ({ type, pem: block }));

/** Checks that a certificate and a private key belong together. Throws CONFIG_INVALID. */
export function parseKeyPair(certificate: string, privateKey: string): KeyPair {
  const fail = (message: string, cause?: unknown): ArgoError =>
    new ArgoError('CONFIG_INVALID', `tls: ${message}`, { cause });
  const blocks = blocksOf(certificate);
  const leaf = blocks.find(({ type }) => type === 'CERTIFICATE');
  const skipped = (types: readonly { type: string }[]): string =>
    `[${types.map(({ type }) => type).join(' ')}]`;
  if (leaf === undefined) {
    if (blocks.length === 0) throw fail('failed to find any PEM data in certificate input');
    if (blocks.length === 1 && blocks[0]?.type.endsWith('PRIVATE KEY'))
      throw fail(
        'failed to find certificate PEM data in certificate input, but did find a private key; PEM inputs may have been switched',
      );
    throw fail(
      `failed to find "CERTIFICATE" PEM block in certificate input after skipping PEM blocks of the following types: ${skipped(blocks)}`,
    );
  }
  const keyBlocks = blocksOf(privateKey);
  const keyBlock = keyBlocks.find(({ type }) => /^(?:.* )?PRIVATE KEY$/.test(type));
  if (keyBlock === undefined) {
    if (keyBlocks.length === 0) throw fail('failed to find any PEM data in key input');
    if (keyBlocks.length === 1 && keyBlocks[0]?.type === 'CERTIFICATE')
      throw fail('found a certificate rather than a key in the PEM for the private key');
    throw fail(
      `failed to find PEM block with type ending in "PRIVATE KEY" in key input after skipping PEM blocks of the following types: ${skipped(keyBlocks)}`,
    );
  }
  let x509: X509Certificate;
  let key: KeyObject;
  try {
    x509 = new X509Certificate(leaf.pem);
  } catch (error) {
    throw fail('failed to parse certificate', error);
  }
  try {
    key = createPrivateKey(keyBlock.pem);
  } catch {
    // Not even as the cause: an error about a key could show parts of it.
    throw fail('failed to parse private key');
  }
  if (key.asymmetricKeyType !== x509.publicKey.asymmetricKeyType)
    throw fail('private key type does not match public key type');
  if (!x509.checkPrivateKey(key)) throw fail('private key does not match public key');
  return { certificate, privateKey };
}

/** What a self-signed certificate is for. */
export interface CertificateOptions {
  /** Host names and IP addresses. */
  readonly hosts: readonly string[];
  readonly organization: string;
  /** For TLS servers by default. */
  readonly usage?: 'server' | 'client';
  /** Makes it usable as its own certificate authority. */
  readonly isCa?: boolean;
  /** An ECDSA key on this curve; an RSA key with 2048 bits when it is missing. */
  readonly curve?: 'P-256' | 'P-384' | 'P-521';
  /** One year by default. */
  readonly validForMs?: number;
}

const YEAR = 365 * 86_400_000;

/** Creates a self-signed certificate with a new key. Throws INVALID_ARGUMENT. */
export async function generateSelfSigned(options: CertificateOptions): Promise<KeyPair> {
  const { hosts, organization, curve, isCa = false, usage = 'server', validForMs = YEAR } = options;
  if (hosts.length === 0) throw new ArgoError('INVALID_ARGUMENT', 'hosts not supplied');
  if (organization === '') throw new ArgoError('INVALID_ARGUMENT', 'organization not supplied');
  const generate = promisify(generateKeyPair);
  const { publicKey, privateKey } = curve
    ? await generate('ec', { namedCurve: curve })
    : await generate('rsa', { modulusLength: 2048 });

  const algorithm = curve
    ? sequence(oid('1.2.840.10045.4.3.2'))
    : sequence(oid('1.2.840.113549.1.1.11'), NULL);
  const name = sequence(set(sequence(oid('2.5.4.10'), der(0x0c, Buffer.from(organization)))));
  const now = Date.now();
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const body = sequence(
    der(0xa0, integer(2)),
    der(0x02, unsigned(randomBytes(16))),
    algorithm,
    name,
    sequence(time(new Date(now)), time(new Date(now + validForMs))),
    name,
    spki,
    der(0xa3, sequence(...extensions(hosts, usage, isCa, spki))),
  );
  const signature = sign('sha256', body, privateKey);
  const certificate = sequence(body, algorithm, bitString(signature, 0));
  return {
    certificate: pemOf('CERTIFICATE', certificate),
    privateKey: privateKey.export({ type: curve ? 'sec1' : 'pkcs1', format: 'pem' }).toString(),
  };
}

function extensions(
  hosts: readonly string[],
  usage: 'server' | 'client',
  isCa: boolean,
  spki: Buffer,
): Buffer[] {
  // Digital signature and key encipherment; certificate authorities also sign certificates.
  const keyUsage = isCa ? bitString(Buffer.from([0b1010_0100]), 2) : bitString(Buffer.from([0b1010_0000]), 5);
  const purpose = oid(usage === 'server' ? '1.3.6.1.5.5.7.3.1' : '1.3.6.1.5.5.7.3.2');
  const names = hosts.map((host) =>
    // Go does not take addresses with a zone for addresses.
    isIP(host) === 0 || host.includes('%') ? der(0x82, Buffer.from(host)) : der(0x87, addressBytes(host)),
  );
  return [
    extension('2.5.29.15', keyUsage, true),
    extension('2.5.29.37', sequence(purpose)),
    extension('2.5.29.19', isCa ? sequence(TRUE) : sequence(), true),
    ...(isCa ? [extension('2.5.29.14', der(0x04, keyId(spki)))] : []),
    extension('2.5.29.17', sequence(...names)),
  ];
}

/** Identifies a public key by its hash. */
const keyId = (spki: Buffer): Buffer => createHash('sha256').update(spki).digest().subarray(0, 20);

/** Four or 16 bytes. An IPv4 address that is written as IPv6 has to become a plain one here. */
function addressBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number));
  const [head = '', tail] = address.split('::');
  const groups = (part: string): number[] =>
    part.split(':').flatMap((group) => {
      if (group.includes('.')) return group.split('.').map(Number);
      return group === '' ? [] : [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 0xff];
    });
  const [start, end] = [groups(head), groups(tail ?? '')];
  const bytes = Buffer.from([...start, ...new Array<number>(16 - start.length - end.length).fill(0), ...end]);
  return bytes.subarray(0, 12).equals(MAPPED_IPV4) ? bytes.subarray(12) : bytes;
}

const MAPPED_IPV4 = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]);

const pemOf = (type: string, content: Buffer): string =>
  `-----BEGIN ${type}-----\n${content.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${type}-----\n`;

// ---------------------------------------------------------------------------------------------------------------
// DER, as far as certificates need it

function der(tag: number, content: Buffer): Buffer {
  const { length } = content;
  if (length < 0x80) return Buffer.concat([Buffer.from([tag, length]), content]);
  const size = unsignedOf(length);
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length]), size, content]);
}

function unsignedOf(value: number): Buffer {
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
}

/** Bytes of a positive integer: without leading zeros, except for one that keeps it from being negative. */
function unsigned(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const digits = bytes.subarray(start);
  return (digits[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), digits]) : digits;
}

const TRUE = der(0x01, Buffer.from([0xff]));
const NULL = der(0x05, Buffer.alloc(0));
const integer = (value: number): Buffer => der(0x02, unsigned(unsignedOf(value)));
const sequence = (...items: Buffer[]): Buffer => der(0x30, Buffer.concat(items));
const set = (...items: Buffer[]): Buffer => der(0x31, Buffer.concat(items));
const bitString = (bytes: Buffer, unusedBits: number): Buffer =>
  der(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));

const extension = (id: string, value: Buffer, isCritical = false): Buffer =>
  sequence(oid(id), ...(isCritical ? [TRUE] : []), der(0x04, value));

function oid(text: string): Buffer {
  const [first = 0, second = 0, ...rest] = text.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const digits = [part & 0x7f];
    for (let left = part >>> 7; left > 0; left >>>= 7) digits.unshift((left & 0x7f) | 0x80);
    bytes.push(...digits);
  }
  return der(0x06, Buffer.from(bytes));
}

/** Two digits for the year until 2049, four from then on. */
function time(value: Date): Buffer {
  const digits = `${value.toISOString().replace(/[-:T]|\.\d+/g, '')}`;
  return value.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(digits.slice(2)))
    : der(0x18, Buffer.from(digits));
}
