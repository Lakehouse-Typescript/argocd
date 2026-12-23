/** Files of the user, with the error messages of Go. */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ArgoError, type ArgoErrorCode, errorMessage } from '../errors.ts';

const REASONS: Readonly<Record<string, [code: ArgoErrorCode, text: string]>> = {
  EACCES: ['PERMISSION_DENIED', 'permission denied'],
  EEXIST: ['ALREADY_EXISTS', 'file exists'],
  EISDIR: ['INVALID_ARGUMENT', 'is a directory'],
  ENOENT: ['NOT_FOUND', 'no such file or directory'],
  ENOSPC: ['FAILED_PRECONDITION', 'no space left on device'],
  ENOTDIR: ['NOT_FOUND', 'not a directory'],
  EPERM: ['PERMISSION_DENIED', 'operation not permitted'],
  EROFS: ['FAILED_PRECONDITION', 'read-only file system'],
};

const errorCode = (error: unknown): string =>
  error instanceof Error && 'code' in error ? String(error.code) : '';

/** An error of the file system as Go prints it: `open config: permission denied`. */
export function fileError(operation: string, path: string, error: unknown): ArgoError {
  const code = errorCode(error);
  const [kind, reason] = REASONS[code] ?? ['INTERNAL', errorMessage(error)];
  return new ArgoError(kind, `${code === 'EISDIR' ? 'read' : operation} ${path}: ${reason}`, {
    cause: error,
  });
}

/** Reads a file. A relative path starts at `cwd`. Throws `NOT_FOUND` when it is missing. */
export async function readUserFile(path: string, cwd = ''): Promise<string> {
  try {
    return await readFile(resolve(cwd, path), 'utf8');
  } catch (error) {
    throw fileError('open', path, error);
  }
}

/** Failures after which a file can still be written in place, for example when it is a mount of its own. */
const CANNOT_REPLACE = new Set(['EACCES', 'EBUSY', 'EPERM', 'EROFS', 'EXDEV']);

/**
 * Writes a file that only its owner may read. Readers see the old or the new content, never a part of it. An existing
 * file keeps its mode, and a link keeps pointing to its target.
 */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  const target = await realpath(path).catch(() => path);
  const mode = await stat(target).then(
    (info) => info.mode & 0o777,
    () => undefined,
  );
  const draft = join(dirname(target), `.${randomBytes(8).toString('hex')}.tmp`);
  try {
    if (mode !== undefined) await access(target, constants.W_OK);
    await writeFile(draft, content, { flag: 'wx', mode: mode ?? 0o600 });
    await rename(draft, target);
  } catch (error) {
    await rm(draft, { force: true });
    if (!CANNOT_REPLACE.has(errorCode(error))) throw fileError('open', path, error);
    await writeFile(target, content, { mode: 0o600 }).catch((inner: unknown) => {
      throw fileError('open', path, inner);
    });
  }
}
