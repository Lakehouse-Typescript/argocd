/** Encryption of what leaves the server but must stay unreadable: the login state in cookies and cached tokens. */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from 'node:crypto';
import { ArgoError } from '../errors.ts';

const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const KEY_SIZE = 32;

/** Derives a key from a random secret; `info` keeps keys for different purposes apart. */
export const keyFromSecret = (secret: Uint8Array, info: string): Buffer =>
  Buffer.from(hkdfSync('sha256', secret, '', info, KEY_SIZE));

/** The last derived key: the server only has one passphrase, and settings are read again whenever they change. */
let lastKey: { readonly digest: Buffer; readonly key: Buffer } | undefined;

/** Derives a key from a passphrase. Slow on purpose for every new one. */
export function keyFromPassphrase(passphrase: string | Uint8Array): Buffer {
  const digest = createHash('sha256').update(passphrase).digest();
  if (lastKey?.digest.equals(digest)) return lastKey.key;
  const key = scryptSync(passphrase, digest, KEY_SIZE, { N: 16384, r: 8, p: 1 });
  lastKey = { digest, key };
  return key;
}

/** Encrypts with AES-GCM. The random nonce comes first in the result. */
export function encrypt(data: Uint8Array | string, key: Uint8Array): Buffer {
  const nonce = randomBytes(NONCE_SIZE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_SIZE });
  return Buffer.concat([nonce, cipher.update(Buffer.from(data)), cipher.final(), cipher.getAuthTag()]);
}

/** Decrypts the result of {@link encrypt}. Throws INVALID_ARGUMENT when it was changed or has another key. */
export function decrypt(data: Uint8Array, key: Uint8Array): Buffer {
  if (data.length < NONCE_SIZE)
    throw new ArgoError('INVALID_ARGUMENT', 'data length is less than nonce size');
  const failed = new ArgoError('INVALID_ARGUMENT', 'cipher: message authentication failed');
  if (data.length < NONCE_SIZE + TAG_SIZE) throw failed;
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, NONCE_SIZE), {
    authTagLength: TAG_SIZE,
  });
  decipher.setAuthTag(data.subarray(-TAG_SIZE));
  try {
    return Buffer.concat([decipher.update(data.subarray(NONCE_SIZE, -TAG_SIZE)), decipher.final()]);
  } catch {
    throw failed;
  }
}
