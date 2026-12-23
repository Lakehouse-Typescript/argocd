/** Where Jsonnet programs get the files from that they import. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ArgoError, errorMessage } from '../errors.ts';
import { goQuote } from './text.ts';

/** An imported file. */
export interface ImportedFile {
  /**
   * Identifies the file. The same path must always come with the same content. It is shown in error messages, is
   * the value of `std.thisFile`, and is what relative imports inside the file are resolved against.
   */
  readonly path: string;
  /** The content. Strings are taken as they are, bytes are decoded as UTF-8 unless `importbin` asks for them. */
  readonly data: string | Uint8Array;
}

/** Finds the files for `import`, `importstr` and `importbin`. */
export interface JsonnetImporter {
  /**
   * Loads a file. Throws an error if that is not possible; its message becomes the message of the Jsonnet error.
   *
   * @param from Path of the file that contains the import, or an empty string for snippets and variables.
   * @param requested The path as written in the program.
   */
  load(from: string, requested: string): ImportedFile;
}

function fail(message: string, cause?: unknown): never {
  throw new ArgoError('JSONNET_FAILED', message, cause === undefined ? undefined : { cause });
}

/** An importer for a fixed set of files. Import paths are looked up as they are written. */
export function memoryImporter(files: ReadonlyMap<string, string | Uint8Array>): JsonnetImporter {
  return {
    load(_from, requested) {
      const data = files.get(requested);
      return data === undefined ? fail(`import not available ${requested}`) : { path: requested, data };
    },
  };
}

/** Files above this size are not imported. */
const MAX_FILE_SIZE = 128 * 2 ** 20;

const SYSTEM_ERRORS: ReadonlyMap<string, string> = new Map([
  ['ENOENT', 'no such file or directory'],
  ['ENOTDIR', 'not a directory'],
  ['EACCES', 'permission denied'],
  ['EPERM', 'operation not permitted'],
  ['ELOOP', 'too many levels of symbolic links'],
  ['ENAMETOOLONG', 'file name too long'],
]);

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : '';
}

/** Describes a failed system call the way Go does. */
function describe(call: string, file: string, error: unknown): string {
  return `${call} ${file}: ${SYSTEM_ERRORS.get(errorCode(error)) ?? errorMessage(error)}`;
}

/** Go's `filepath.Join`: like `path.join`, but without a trailing slash, and empty instead of `.`. */
function joinPath(base: string, file: string): string {
  if (base === '' && file === '') return '';
  const joined = path.join(base, file);
  return joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
}

/**
 * An importer that reads files below a root directory and refuses everything else, no matter whether a path leaves
 * the root through `..`, as an absolute path or through a symbolic link. Only regular files are read.
 *
 * Relative paths are looked up next to the importing file first and then in the library directories, of which the
 * last one has the highest priority. Library directories are relative to the root unless they are absolute.
 */
export function confinedImporter(root: string, libraries: readonly string[] = []): JsonnetImporter {
  const realRoot = resolveRoot(root);
  const bases = libraries.map((library) => path.resolve(root, library)).reverse();
  const files = new Map<string, ImportedFile>();
  return {
    load(from, requested) {
      const found = locate(from.slice(0, from.lastIndexOf('/') + 1), requested, bases);
      let file = files.get(found);
      if (file === undefined) {
        file = { path: found, data: readConfined(realRoot, found, requested) };
        files.set(found, file);
      }
      return file;
    },
  };
}

function resolveRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch (error) {
    fail(`failed to resolve jsonnet import root: ${describe('lstat', root, error)}`, error);
  }
}

/** The first candidate that exists. Symbolic links count as existing even when they lead nowhere. */
function locate(directory: string, requested: string, bases: readonly string[]): string {
  // A null byte would make Node throw a type error.
  if (!requested.includes('\0')) {
    const candidates = path.isAbsolute(requested)
      ? [requested]
      : [directory, ...bases].map((base) => joinPath(base, requested));
    for (const candidate of candidates) {
      try {
        lstatSync(candidate);
        return candidate;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') fail(describe('lstat', candidate, error), error);
      }
    }
  }
  fail(`couldn't open import ${goQuote(requested)}: no match locally or in the Jsonnet library paths`);
}

function readConfined(realRoot: string, found: string, requested: string): Uint8Array {
  const name = goQuote(requested);
  let resolved: string;
  try {
    resolved = realpathSync(found);
  } catch (error) {
    fail(`failed to resolve jsonnet import ${name}: ${describe('lstat', found, error)}`, error);
  }
  const relative = path.relative(realRoot, resolved);
  if (relative === '' || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    fail(`jsonnet import ${name} resolves outside repository root`);
  }
  let descriptor: number;
  try {
    // The path has been resolved, so a link here means that somebody is changing the files right now. Without
    // O_NONBLOCK, opening a named pipe would block.
    descriptor = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    fail(describe('open', found, error), error);
  }
  try {
    const status = fstatSync(descriptor);
    if (!status.isFile()) fail(`jsonnet import ${name} is not a regular file`);
    if (status.size > MAX_FILE_SIZE) fail(`jsonnet import ${name} is larger than ${MAX_FILE_SIZE} bytes`);
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
