/** Hashes of passwords. */
import { compare, hash } from 'bcryptjs';
import { ArgoError } from '../errors.ts';

const COST = 10;
const MAX_BYTES = 72;

/** Hashes a password with bcrypt. Throws INVALID_ARGUMENT for an empty one and for more than 72 bytes. */
export async function hashPassword(password: string): Promise<string> {
  if (password === '') throw new ArgoError('INVALID_ARGUMENT', 'blank passwords are not allowed');
  if (Buffer.byteLength(password) > MAX_BYTES)
    throw new ArgoError('INVALID_ARGUMENT', 'bcrypt: password length exceeds 72 bytes');
  return await hash(password, COST);
}

/** True when the password belongs to the hash. An empty password never does. */
export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  if (password === '') return false;
  try {
    return await compare(password, passwordHash);
  } catch {
    return false;
  }
}
