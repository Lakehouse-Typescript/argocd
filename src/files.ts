/** Files, and their errors with the messages of Go. */
import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, lstat, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ArgoError, type ArgoErrorCode, errorMessage } from './errors.ts';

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

/** The code of a file system error, such as `ENOENT`, also when {@link fileError} made it. */
export function fileErrorCode(error: unknown): string | undefined {
  const source = error instanceof ArgoError ? error.cause : error;
  if (source instanceof ArgoError || !(source instanceof Error) || !('code' in source)) return undefined;
  return typeof source.code === 'string' ? source.code : undefined;
}

/** The text of a file system error as Go writes it: `open /a: no such file or directory`. */
export function fileErrorText(error: unknown): string {
  const message = errorMessage(error);
  if (error instanceof ArgoError || fileErrorCode(error) === undefined) return message;
  const [, reason, call, path] = /^[A-Z0-9]+: (.*?), (\w+)(?: '(.*)')?$/s.exec(message) ?? [];
  if (reason === undefined) return message;
  return `${call === 'scandir' ? 'open' : call}${path === undefined ? '' : ` ${path}`}: ${reason}`;
}

/** The error to throw for a file system error; other errors stay as they are. */
export const fileError = (error: unknown): unknown =>
  error instanceof ArgoError || fileErrorCode(error) === undefined
    ? error
    : new ArgoError('INTERNAL', fileErrorText(error), { cause: error });

/** True when nothing exists at the path. */
export const isMissing = (error: unknown): boolean => {
  const code = fileErrorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Like `stat`, but `undefined` when there is nothing. */
export async function statIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw fileError(error);
  }
}

/** Like `lstat`, but `undefined` when there is nothing. */
export async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw fileError(error);
  }
}

/** The error for an operation on a path that a user has given: `open config: permission denied`. */
export function pathError(operation: string, path: string, error: unknown): ArgoError {
  const code = fileErrorCode(error) ?? '';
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
    throw pathError('open', path, error);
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
    if (!CANNOT_REPLACE.has(fileErrorCode(error) ?? '')) throw pathError('open', path, error);
    await writeFile(target, content, { mode: 0o600 }).catch((inner: unknown) => {
      throw pathError('open', path, inner);
    });
  }
}
