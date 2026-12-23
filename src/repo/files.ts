/** Paths of the repo server: temporary directories, and checks that user paths stay inside a repository. */
import { randomUUID } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { tryParseUrl } from '../git/url.ts';
import { compareStrings } from '../json/index.ts';
import type { Logger } from '../log.ts';

/** Gives every key, such as the URL of a repository, a directory with a random name that nobody can guess. */
export class TempPaths {
  readonly #root: string;
  readonly #paths = new Map<string, string>();

  constructor(root: string) {
    this.#root = root;
  }

  /** Uses an existing directory for a key. */
  add(key: string, path: string): void {
    this.#paths.set(key, path);
  }

  /** The directory of a key. It may not exist yet. */
  get(key: string): string {
    let path = this.#paths.get(key);
    if (path === undefined) {
      path = join(this.#root, randomUUID());
      this.#paths.set(key, path);
    }
    return path;
  }

  /** The directory of a key that was used before. */
  find(key: string): string | undefined {
    return this.#paths.get(key);
  }

  /** Forgets a key. */
  remove(key: string): void {
    this.#paths.delete(key);
  }

  /** Replaces all directories in a text by a dot. */
  redact(text: string): string {
    let result = text;
    for (const path of this.#paths.values()) result = result.replaceAll(path, '.');
    return result;
  }
}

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

/** True for `root` and everything below it. Does not look at symbolic links. */
export const isInside = (path: string, root: string): boolean => {
  const rest = relative(root, path);
  return rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest);
};

/** Follows all symbolic links. Returns `undefined` when the result is not below `root`; throws when it is missing. */
export async function resolveInside(path: string, root: string): Promise<string | undefined> {
  const [target, base] = await Promise.all([realpath(path), realpath(root)]);
  return target !== base && isInside(target, base) ? target : undefined;
}

/** The directory of an application in a repository. Throws when the path leaves the repository or is missing. */
export async function appDirectory(root: string, path: string): Promise<string> {
  const fail = (problem: string): ArgoError => new ArgoError('INVALID_ARGUMENT', `${path}: ${problem}`);
  if (isAbsolute(path)) throw fail('app path is absolute');
  const directory = join(root, path).replace(/(?<=.)\/$/, '');
  if (!isInside(directory, root)) throw fail('app path outside root');
  const info = await statIfExists(directory);
  if (!info) throw new AppPathMissingError(path);
  if (!info.isDirectory()) throw fail('app path is not a directory');
  return directory;
}

/** The directory of an application does not exist in the repository. */
export class AppPathMissingError extends ArgoError {
  constructor(path: string) {
    super('NOT_FOUND', `${path}: app path does not exist`);
    this.name = 'AppPathMissingError';
  }
}

/** A file or directory found by {@link walk}. */
export interface WalkEntry {
  path: string;
  /** Path relative to where the walk started. */
  relativePath: string;
  entry: Dirent;
}

/**
 * Visits everything below a directory in the order of Go's `filepath.Walk`, without following symbolic links.
 *
 * @param isSkipped Tells which directories to leave out, with everything in them.
 */
export async function* walk(
  root: string,
  isSkipped: (relativePath: string, entry: Dirent) => boolean = () => false,
  signal?: AbortSignal,
): AsyncGenerator<WalkEntry, void, undefined> {
  const pending: WalkEntry[] = await listDirectory(root, '');
  for (let next = pending.pop(); next; next = pending.pop()) {
    throwIfAborted(signal);
    const isDirectory = next.entry.isDirectory();
    if (isDirectory && isSkipped(next.relativePath, next.entry)) continue;
    yield next;
    if (isDirectory)
      for (const child of await listDirectory(next.path, `${next.relativePath}/`)) pending.push(child);
  }
}

/** The entries of a directory, the last one first. */
async function listDirectory(path: string, prefix: string): Promise<WalkEntry[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    // Someone may have removed a temporary directory in the meantime.
    if (prefix !== '' && isMissing(error)) return [];
    throw fileError(error);
  }
  return entries
    .sort((a, b) => compareStrings(b.name, a.name))
    .map((entry) => ({ path: join(path, entry.name), relativePath: prefix + entry.name, entry }));
}

/**
 * Finds a symbolic link that is absolute or leaves the directory on its way to the target. Returns its path relative
 * to `root`.
 *
 * @param skipped Paths, relative to `root`, that are not searched.
 */
export async function findEscapingLink(
  root: string,
  skipped: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string | undefined> {
  for await (const { path, relativePath, entry } of walk(root, (name) => skipped.includes(name), signal)) {
    if (!entry.isSymbolicLink() || skipped.includes(relativePath)) continue;
    const target = await readLinkIfAny(path);
    if (target !== undefined && leaves(root, dirname(path), target)) return relativePath;
  }
  return undefined;
}

function leaves(root: string, directory: string, target: string): boolean {
  if (isAbsolute(target)) return true;
  let current = directory;
  for (const part of target.split('/')) {
    current = join(current, part);
    if (!isInside(current, root)) return true;
  }
  return false;
}

/** A value file: a path in the file system, or a URL for Helm to load. */
export interface ResolvedValueFile {
  path: string;
  isRemote: boolean;
}

/**
 * Finds a file that a user names in an application: relative to the application, to the repository when it starts
 * with a slash, or a URL with an allowed scheme. Throws when it is outside of the repository.
 */
export async function resolveValueFile(
  appPath: string,
  root: string,
  file: string,
  allowedSchemes: readonly string[],
  logger: Logger,
): Promise<ResolvedValueFile> {
  const scheme = tryParseUrl(file)?.scheme;
  if (scheme) {
    if (allowedSchemes.some((allowed) => allowed.toLowerCase() === scheme.toLowerCase()))
      return { path: file, isRemote: true };
    throw new ArgoError('INVALID_ARGUMENT', `the URL scheme '${scheme}' is not allowed`);
  }
  return { path: await resolveInRepository(appPath, root, file, false, logger), isRemote: false };
}

/** Like {@link resolveValueFile} for a directory, which may be the root of the repository. */
export const resolveDirectory = (root: string, directory: string, logger: Logger): Promise<string> =>
  resolveInRepository(root, root, directory, true, logger);

async function resolveInRepository(
  appPath: string,
  root: string,
  file: string,
  allowRoot: boolean,
  logger: Logger,
): Promise<string> {
  // Users see the message, so it does not tell where the repository is.
  const fail = (path: string, reason: string): ArgoError => {
    logger.error(`failed to resolve path '${path}': ${reason}`);
    return new ArgoError(
      'INVALID_ARGUMENT',
      'internal error: failed to resolve path. Check logs for more details',
    );
  };
  const base = resolve(root);
  let path = join(isAbsolute(file) ? base : resolve(appPath), file);
  for (let depth = 0; ; depth++) {
    const target = await readLinkIfAny(path);
    if (target === undefined) break;
    if (depth === MAX_LINKS) throw fail(root, 'maximum nesting level reached');
    path = isAbsolute(target) ? target : join(dirname(path), target);
  }
  path = resolve(path);
  if (path === base) {
    if (allowRoot) return path;
    throw fail(path, 'path resolved to repository root, which is not allowed');
  }
  if (!isInside(path, base))
    throw new ArgoError('INVALID_ARGUMENT', `file '${file}' resolved to outside repository root`);
  return path;
}

const MAX_LINKS = 10;

async function readLinkIfAny(path: string): Promise<string | undefined> {
  try {
    return await readlink(path);
  } catch {
    return undefined;
  }
}
