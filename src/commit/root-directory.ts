/** Writes the files of a commit without ever leaving the clone, whatever paths and links there are. */
import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError, errorMessage } from '../errors.ts';
import { fileErrorCode } from '../repo/files.ts';

const MAX_LINKS = 8;
/** Resolving ends when a path takes more steps and more restarts than this. */
const MAX_STEPS = 255;
const MAX_RESTARTS = 8;

const ESCAPES = 'path escapes from parent';

/** Texts of Go where those of Node differ. */
const REASONS = new Map([
  ['EEXIST', 'file exists'],
  ['EISDIR', 'is a directory'],
  ['ENAMETOOLONG', 'file name too long'],
]);

/** Why a path cannot be used. */
class PathProblem extends Error {}

/** Where a symbolic link that must be followed leads to. */
interface Link {
  target: string;
}

/** What happens at the parts of a path. `path` is that of a part whose parents are real directories. */
interface Visitor<T> {
  /** Enters a directory in the middle of the path. */
  enter(path: string, name: string): Promise<Link | undefined>;
  /** Handles the end of the path. */
  finish(path: string, name: string): Promise<Link | { value: T }>;
  /** Accepts anything at the end of the path, even if it ends in a slash. */
  ignoresSlash?: boolean;
}

/**
 * A directory with the rules of Go's `os.Root`: links are followed as long as they stay inside. In addition nothing
 * can be written to a `.git` directory, where a file could change what `git` does.
 *
 * The checks do not hold when another process changes the directory at the same time.
 */
export class RootDirectory {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Creates a directory and its parents. Nothing happens when it exists. */
  createDirectory(path: string): Promise<void> {
    return this.#walk('mkdirat', path, {
      ignoresSlash: true,
      enter: async (directory, name) => {
        try {
          return await enterDirectory(directory);
        } catch (error) {
          if (fileErrorCode(error) !== 'ENOENT') throw problem('openat', name, error);
        }
        await make(directory, name);
        return undefined;
      },
      finish: async (directory, name) => {
        const file = await lstatOrMissing(directory);
        const isDone = file?.isSymbolicLink()
          ? await this.#leadsToDirectory(path, name)
          : file?.isDirectory();
        if (!isDone) await make(directory, name);
        return { value: undefined };
      },
    });
  }

  /** Opens an empty file for writing; an existing one loses its content but keeps its mode. */
  openFile(path: string, mode = 0o666): Promise<FileHandle> {
    const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
    return this.#walk('openat', path, {
      enter: enterDirectory,
      finish: async (file) => (await linkAt(file)) ?? { value: await open(file, flags, mode) },
    });
  }

  /** False for a link to nothing. */
  async #leadsToDirectory(path: string, name: string): Promise<boolean> {
    let target: Stats;
    try {
      target = await this.#walk<Stats>('statat', path, {
        enter: enterDirectory,
        finish: async (file) => (await linkAt(file)) ?? { value: await lstat(file) },
      });
    } catch (error) {
      if (fileErrorCode(error) === 'ENOENT') return false;
      throw problem('mkdirat', name, error);
    }
    if (target.isDirectory()) return true;
    throw problem('mkdirat', name, new PathProblem('not a directory'));
  }

  async #walk<T>(operation: string, path: string, visitor: Visitor<T>): Promise<T> {
    try {
      return await walk(this.path, path, visitor);
    } catch (error) {
      throw error instanceof ArgoError ? error : problem(operation, path, error);
    }
  }
}

function problem(operation: string, path: string, error: unknown): ArgoError {
  const code = fileErrorCode(error) ?? '';
  const message = errorMessage(error);
  // Node writes `ENOSPC: no space left on device, open '/tmp/a'`.
  const reason = REASONS.get(code) ?? /^[A-Z0-9]+: (.*?), \w+/.exec(message)?.[1] ?? message;
  const text = `${operation} ${path}: ${error instanceof ArgoError ? message : reason}`;
  return new ArgoError(code === '' ? 'INVALID_ARGUMENT' : 'INTERNAL', text, { cause: error });
}

async function make(directory: string, name: string): Promise<void> {
  try {
    await mkdir(directory);
  } catch (error) {
    throw problem('mkdirat', name, error);
  }
}

async function lstatOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (fileErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function linkAt(path: string): Promise<Link | undefined> {
  const file = await lstatOrMissing(path);
  return file?.isSymbolicLink() ? { target: await readlink(path) } : undefined;
}

async function enterDirectory(path: string): Promise<Link | undefined> {
  const directory = await lstat(path);
  if (directory.isSymbolicLink()) return { target: await readlink(path) };
  if (!directory.isDirectory()) throw new PathProblem('not a directory');
  return undefined;
}

/** `doInRoot` of Go: resolves one part after the other, since `..` leads to the real parent of a linked directory. */
async function walk<T>(root: string, path: string, visitor: Visitor<T>): Promise<T> {
  let { parts, endsInSlash } = splitPath(path);
  let links = 0;
  let restarts = 0;
  let index = 0;
  for (let step = 1; step <= MAX_STEPS || restarts <= MAX_RESTARTS; step++) {
    if (parts[index] === '..') {
      let end = index;
      while (parts[end] === '..') end++;
      const count = end - index;
      if (count > index) throw new PathProblem(ESCAPES);
      parts = parts.toSpliced(index - count, 2 * count);
      if (parts.length === 0) parts = ['.'];
      restarts++;
      index = 0;
      continue;
    }
    if (parts[index]?.toLowerCase() === '.git') throw new PathProblem('path is inside of a .git directory');
    const name = parts.slice(0, index + 1).join('/');
    const location = join(root, name);
    const isLast = index === parts.length - 1;
    let link: Link | undefined;
    if (!isLast) link = await visitor.enter(location, name);
    else if (endsInSlash && !visitor.ignoresSlash) link = await enterDirectory(location);
    if (isLast && !link) {
      const end = await visitor.finish(location, name);
      if ('value' in end) return end.value;
      link = end;
    }
    if (!link) {
      index++;
      continue;
    }
    if (++links > MAX_LINKS) throw new PathProblem('too many levels of symbolic links');
    const target = splitPath(link.target, parts.slice(0, index), parts.slice(index + 1));
    if (isLast && target.endsInSlash) endsInSlash = true;
    parts = target.parts;
  }
  throw new PathProblem('file name too long');
}

/** `splitPathInRoot` of Go. `before` and `after` are the parts around a link, `path` is where it leads to. */
function splitPath(
  path: string,
  before: readonly string[] = [],
  after: readonly string[] = [],
): { parts: string[]; endsInSlash: boolean } {
  if (path === '') throw new PathProblem('empty path');
  if (path.startsWith('/')) throw new PathProblem(ESCAPES);
  if (path.includes('\0')) throw new PathProblem('invalid argument');
  const names = path.split(/\/+/);
  const endsInSlash = names.at(-1) === '';
  if (endsInSlash) names.pop();
  // A dot at the end stays, so that something is left to open.
  const isNeeded = (name: string, index: number): boolean =>
    name !== '.' || (index === names.length - 1 && after.length === 0);
  return { parts: [...before, ...names.filter(isNeeded), ...after], endsInSlash };
}
