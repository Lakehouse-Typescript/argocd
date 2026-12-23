/** Packs directories into tar archives and unpacks them again, without ever writing outside of the target. */
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { throwIfAborted } from '../async.ts';
import { ArgoError, wrapError } from '../errors.ts';
import { fileErrorText, lstatIfExists } from '../files.ts';
import { matchDoublestar } from '../git/doublestar.ts';
import { matchPath } from '../glob/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { walk } from './files.ts';

const BLOCK = 512;
/** Limit for names and other extra headers, which are kept in memory. */
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_LINKS = 40;

// ---------------------------------------------------------------------------------------------------------------
// Packing

/** A packed directory in a temporary file. */
export interface Archive {
  /** The archive, compressed with gzip. */
  path: string;
  size: number;
  /** SHA-256 of the file in hexadecimal. */
  checksum: string;
  /** Number of regular files in it. */
  files: number;
  /** Deletes the file. */
  close(): Promise<void>;
}

/** Which files {@link packDirectory} takes. */
export interface PackOptions {
  /** Files must match one of these patterns, when given. */
  include?: readonly string[];
  /** Files and directories that match one of these are left out. */
  exclude?: readonly string[];
  signal?: AbortSignal | undefined;
}

/** Packs the files, directories and links of a directory. */
export async function packDirectory(directory: string, options: PackOptions = {}): Promise<Archive> {
  const temporary = await mkdtemp(join(tmpdir(), 'argocd-tar-'));
  const close = (): Promise<void> => rm(temporary, { recursive: true, force: true });
  try {
    const path = join(temporary, 'files.tar.gz');
    const counts = { files: 0 };
    const hash = createHash('sha256');
    let size = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const entries = Readable.from(tarEntries(directory, options, counts), { objectMode: false });
    const { signal } = options;
    await pipeline(
      entries,
      createGzip(),
      tap,
      createWriteStream(path, { mode: 0o600 }),
      signal ? { signal } : {},
    );
    return { path, size, checksum: hash.digest('hex'), files: counts.files, close };
  } catch (error) {
    await close();
    throwIfAborted(options.signal);
    throw new ArgoError('INTERNAL', `error creating app tgz file: ${fileErrorText(error)}`, { cause: error });
  }
}

async function* tarEntries(
  directory: string,
  options: PackOptions,
  counts: { files: number },
): AsyncGenerator<Buffer> {
  const isExcluded = (path: string): boolean =>
    options.exclude?.some((pattern) => matches(pattern, path, path)) === true;
  for await (const { path, relativePath, entry } of walk(directory, isExcluded, options.signal)) {
    if (!entry.isDirectory()) {
      if (isExcluded(relativePath)) continue;
      const { include } = options;
      if (include && !include.some((pattern) => matches(pattern, relativePath, entry.name))) continue;
    }
    const info = await lstat(path);
    if (info.isDirectory()) yield header(relativePath, info, '5');
    else if (info.isSymbolicLink()) yield header(relativePath, info, '2', await readlink(path));
    else if (info.isFile()) {
      yield* fileEntry(path, relativePath);
      counts.files++;
    }
  }
  yield Buffer.alloc(2 * BLOCK);
}

/** Patterns with a slash are for paths, others for `name`. */
const matches = (pattern: string, path: string, name: string): boolean =>
  pattern.includes('/') ? matchDoublestar(pattern, path) : matchPath(pattern, name);

async function* fileEntry(path: string, name: string): AsyncGenerator<Buffer> {
  const file = await open(path);
  try {
    // The size must be that of the open file, which may have changed since it was listed.
    const info = await file.stat();
    yield header(name, info, '0');
    let left = info.size;
    while (left > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(left, 64 * 1024));
      const { bytesRead } = await file.read(buffer, 0, buffer.length);
      if (bytesRead === 0) throw new ArgoError('INTERNAL', `${name} became smaller while it was read`);
      left -= bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    yield padding(info.size);
  } finally {
    await file.close();
  }
}

const padding = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** The header of an entry, preceded by an extended one for values that do not fit. */
function header(name: string, info: Stats, type: '0' | '2' | '5', target = ''): Buffer {
  const size = type === '0' ? info.size : 0;
  const extended: [string, string][] = [];
  if (!fits(name)) extended.push(['path', name]);
  if (!fits(target)) extended.push(['linkpath', target]);
  if (size > 0o77777777777) extended.push(['size', String(size)]);
  const mtime = Math.max(0, Math.floor(info.mtimeMs / 1000));
  const block = headerBlock({ name, type, target, size, mode: info.mode & 0o777, mtime });
  if (extended.length === 0) return block;
  const records = Buffer.concat(extended.map(([key, value]) => extendedRecord(key, value)));
  return Buffer.concat([
    headerBlock({ name: 'extended', type: 'x', target: '', size: records.length, mode: 0o644, mtime }),
    records,
    padding(records.length),
    block,
  ]);
}

const fits = (text: string): boolean => /^[\x20-\x7e]{0,100}$/.test(text);

function headerBlock(entry: {
  name: string;
  type: string;
  target: string;
  size: number;
  mode: number;
  mtime: number;
}): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number): void => {
    const text = value.toString(8);
    // Too large values are in the extended header.
    block.write(`${text.length < length ? text.padStart(length - 1, '0') : '0'.repeat(length - 1)}\0`, at);
  };
  block.write(entry.name, 0, 100);
  octal(entry.mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(entry.size, 124, 12);
  octal(entry.mtime, 136, 12);
  block.fill(' ', 148, 156);
  block.write(entry.type, 156);
  block.write(entry.target, 157, 100);
  block.write('ustar\x0000', 257, 'latin1');
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** `<length> key=value\n`, where the length counts itself. */
function extendedRecord(key: string, value: string): Buffer {
  const rest = ` ${key}=${value}\n`;
  const size = Buffer.byteLength(rest);
  let length = size + String(size).length;
  length = size + String(length).length;
  return Buffer.from(`${length}${rest}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Unpacking

/** Options of {@link unpackArchive}. */
export interface UnpackOptions {
  /** The archive is compressed. */
  isCompressed: boolean;
  /** Most bytes the uncompressed archive may have; `Infinity` for no limit. */
  maxSize: number;
  /** Gives files the permissions they have in the archive. */
  keepMode?: boolean;
  signal?: AbortSignal | undefined;
}

/** Unpacks an archive file into a directory. Entries that would leave the directory are an error. */
export const unpackFile = (path: string, directory: string, options: UnpackOptions): Promise<void> =>
  unpackArchive(createReadStream(path), directory, options);

/** Unpacks an archive from a stream, see {@link unpackFile}. */
export async function unpackArchive(
  source: Readable,
  directory: string,
  options: UnpackOptions,
): Promise<void> {
  if (!isAbsolute(directory)) {
    throw new ArgoError('INVALID_ARGUMENT', `dstPath points to a relative path: ${directory}`);
  }
  await mkdir(directory, { recursive: true });
  const root = new Root(await realpath(directory));
  const reader = new BlockReader(options.maxSize);
  const unpack = async (chunks: AsyncIterable<Buffer>): Promise<void> => {
    reader.start(chunks);
    for (;;) {
      const entry = await readEntry(reader).catch((error: unknown) => {
        throw wrapError('error while iterating on tar reader', error);
      });
      if (!entry) return;
      await writeEntry(root, entry, reader, options.keepMode === true);
      await reader.skip(entry.size - reader.taken + padding(entry.size).length);
    }
  };
  const { signal } = options;
  try {
    if (options.isCompressed) await pipeline(source, createGunzip(), unpack, signal ? { signal } : {});
    else await pipeline(source, unpack, signal ? { signal } : {});
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof ArgoError) throw error;
    throw new ArgoError('INVALID_ARGUMENT', `error reading file: ${fileErrorText(error)}`, { cause: error });
  }
}

/** Reads a stream in pieces of a wanted size, up to a limit. */
class BlockReader {
  /** Bytes of the content of the current entry that were read. */
  taken = 0;
  #chunks: AsyncIterator<Buffer> | undefined;
  #current: Buffer = Buffer.alloc(0);
  #left: number;

  constructor(maxSize: number) {
    this.#left = maxSize;
  }

  start(chunks: AsyncIterable<Buffer>): void {
    this.#chunks = chunks[Symbol.asyncIterator]();
  }

  /** The next bytes, at most `limit`; empty at the end. */
  async #next(limit: number): Promise<Buffer> {
    while (this.#current.length === 0 && this.#left > 0) {
      const result = await this.#chunks?.next();
      if (!result || result.done) return Buffer.alloc(0);
      this.#current = result.value.subarray(0, this.#left);
      this.#left -= this.#current.length;
    }
    const piece = this.#current.subarray(0, limit);
    this.#current = this.#current.subarray(piece.length);
    return piece;
  }

  /** Reads exactly `size` bytes; `undefined` when the stream ends before the first one. */
  async read(size: number): Promise<Buffer | undefined> {
    const pieces: Buffer[] = [];
    let length = 0;
    while (length < size) {
      const piece = await this.#next(size - length);
      if (piece.length === 0) {
        if (length === 0) return undefined;
        throw unexpectedEnd();
      }
      pieces.push(piece);
      length += piece.length;
    }
    return pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
  }

  /** The content of an entry in pieces. */
  async *content(size: number): AsyncGenerator<Buffer> {
    while (this.taken < size) {
      const piece = await this.#next(size - this.taken);
      if (piece.length === 0) throw unexpectedEnd();
      this.taken += piece.length;
      yield piece;
    }
  }

  async skip(size: number): Promise<void> {
    for (let left = size; left > 0; ) {
      const piece = await this.#next(left);
      if (piece.length === 0) throw wrapError('error while iterating on tar reader', unexpectedEnd());
      left -= piece.length;
    }
  }
}

const unexpectedEnd = (): ArgoError => new ArgoError('INVALID_ARGUMENT', 'unexpected EOF');
const invalidHeader = (): ArgoError => new ArgoError('INVALID_ARGUMENT', 'archive/tar: invalid tar header');

interface TarEntry {
  name: string;
  type: string;
  target: string;
  size: number;
  mode: number;
}

/** Reads the next header with everything that belongs to it; `undefined` at the end of the archive. */
async function readEntry(reader: BlockReader): Promise<TarEntry | undefined> {
  const extended = new Map<string, string>();
  for (;;) {
    const block = await reader.read(BLOCK);
    if (!block || block.every((byte) => byte === 0)) return undefined;
    checkSum(block);
    const type = String.fromCharCode(block[156] ?? 0).replace('\0', '0');
    const size = numberAt(block, 124, 12);
    if ('xgLK'.includes(type)) {
      if (size > MAX_HEADER_BYTES) throw invalidHeader();
      const data = (await reader.read(size + padding(size).length))?.subarray(0, size) ?? Buffer.alloc(0);
      if (type === 'L') extended.set('path', textOf(data));
      else if (type === 'K') extended.set('linkpath', textOf(data));
      // Global headers have no values for single files.
      else if (type === 'x') for (const [key, value] of extendedRecords(data)) extended.set(key, value);
      continue;
    }
    reader.taken = 0;
    const isPosix = block.toString('latin1', 257, 263) === 'ustar\0';
    const prefix = isPosix ? textOf(block.subarray(345, 500)) : '';
    const name = extended.get('path') || (prefix === '' ? '' : `${prefix}/`) + textOf(block.subarray(0, 100));
    const isDirectory = type === '0' && name.endsWith('/');
    // Links and directories have no content, whatever their header says.
    const contentSize = '123456'.includes(type) || isDirectory ? 0 : Number(extended.get('size') ?? size);
    if (!Number.isSafeInteger(contentSize) || contentSize < 0) throw invalidHeader();
    return {
      name,
      type: isDirectory ? '5' : type,
      target: extended.get('linkpath') || textOf(block.subarray(157, 257)),
      size: contentSize,
      mode: numberAt(block, 100, 8),
    };
  }
}

const textOf = (bytes: Buffer): string => {
  const end = bytes.indexOf(0);
  return bytes.toString('utf8', 0, end < 0 ? bytes.length : end);
};

/** A number in octal digits, or in binary when the first bit is set. */
function numberAt(block: Buffer, at: number, length: number): number {
  const field = block.subarray(at, at + length);
  if (((field[0] ?? 0) & 0x80) !== 0) {
    const value = field.reduce((sum, byte, i) => sum * 256 + (i === 0 ? byte & 0x7f : byte), 0);
    if (!Number.isSafeInteger(value)) throw invalidHeader();
    return value;
  }
  const digits = field.toString('latin1').replace(/^[ \0]+|[ \0]+$/g, '');
  if (!/^[0-7]*$/.test(digits)) throw invalidHeader();
  return digits === '' ? 0 : Number.parseInt(digits, 8);
}

function checkSum(block: Buffer): void {
  const isInChecksum = (i: number): boolean => i >= 148 && i < 156;
  const unsigned = block.reduce((sum, byte, i) => sum + (isInChecksum(i) ? 32 : byte), 0);
  const signed = block.reduce((sum, byte, i) => sum + (isInChecksum(i) ? 32 : (byte << 24) >> 24), 0);
  const expected = numberAt(block, 148, 8);
  if (expected !== unsigned && expected !== signed) throw invalidHeader();
}

function* extendedRecords(data: Buffer): Generator<[string, string]> {
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(' ', at);
    const length = Number(space < 0 ? Number.NaN : data.toString('latin1', at, space));
    const end = at + length;
    if (!Number.isInteger(length) || end <= space || end > data.length || data[end - 1] !== 0x0a) {
      throw invalidHeader();
    }
    const [, key, value] = /^([^=]+)=(.*)$/s.exec(data.toString('utf8', space + 1, end - 1)) ?? [];
    if (key === undefined || value === undefined) throw invalidHeader();
    yield [key, value];
    at = end;
  }
}

async function writeEntry(
  root: Root,
  entry: TarEntry,
  reader: BlockReader,
  keepMode: boolean,
): Promise<void> {
  const name = normalize(entry.name).replace(/^\/|\/$/g, '');
  if (name === '' || name === '.') return;
  if (entry.type === '5') {
    await failing('error creating nested folders', root.makeDirectories(name, keepMode ? entry.mode : 0o755));
  } else if (entry.type === '2') await writeLink(root, name, normalize(entry.target));
  else if (entry.type === '0') {
    await failing('error creating nested folders', root.makeDirectories(dirname(name), 0o755));
    const target = await failing(`error creating file ${quote(name)}`, root.locate(name));
    const mode = keepMode ? entry.mode & 0o777 : 0o644;
    const file = await failing(`error creating file ${quote(name)}`, open(target, 'w', mode));
    try {
      const write = async (): Promise<void> => {
        for await (const piece of reader.content(entry.size)) await file.writeFile(piece);
      };
      await failing('error writing tgz file', write());
    } finally {
      await file.close();
    }
  }
}

async function writeLink(root: Root, name: string, target: string): Promise<void> {
  // A link through another link can point to somewhere else than its path says.
  const parent = await root.findLinkAbove(name);
  if (parent !== undefined) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `illegal symlink parent directory ${quote(parent)} for ${quote(name)}`,
    );
  }
  const directory = dirname(name);
  await failing('error creating nested folders', root.makeDirectories(directory, 0o755));
  const path = join(directory, target);
  await failing(`error checking symlink ${quote(path)} target`, root.locate(path));
  const link = relative(join('/', directory), join('/', path)) || '.';
  await failing(
    'error creating symlink',
    symlink(link, join(await root.locate(directory), name.slice(name.lastIndexOf('/') + 1))),
  );
}

async function failing<T>(step: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ArgoError) throw wrapError(step, error);
    throw new ArgoError('INVALID_ARGUMENT', `${step}: ${fileErrorText(error)}`, { cause: error });
  }
}

/** A directory that paths with links cannot leave, like Go's `os.Root`. Nobody else may change it meanwhile. */
class Root {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  /** The real path for a name; the last part may be missing. Throws when it is outside of the directory. */
  async locate(name: string, createMode?: number): Promise<string> {
    const call = createMode === undefined ? 'statat' : 'mkdirat';
    const escapes = new ArgoError('INVALID_ARGUMENT', `${call} ${name}: path escapes from parent`);
    const pending = name.split('/').reverse();
    let current = '';
    let links = 0;
    for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (current === '') throw escapes;
        current = dirname(current) === '.' ? '' : dirname(current);
        continue;
      }
      const next = join(current, part);
      const info = await lstatIfExists(join(this.#path, next));
      if (!info && createMode !== undefined) await mkdir(join(this.#path, next), { mode: createMode });
      if (info?.isSymbolicLink()) {
        const target = await readlink(join(this.#path, next));
        if (isAbsolute(target)) throw escapes;
        if (++links > MAX_LINKS) throw new ArgoError('INVALID_ARGUMENT', 'too many levels of symbolic links');
        pending.push(...target.split('/').reverse());
        continue;
      }
      current = next;
    }
    return join(this.#path, current);
  }

  async makeDirectories(name: string, mode: number): Promise<void> {
    await this.locate(name, mode & 0o777);
  }

  /** The first part of the way to a name that is a link. */
  async findLinkAbove(name: string): Promise<string | undefined> {
    for (let at = name.indexOf('/'); at >= 0; at = name.indexOf('/', at + 1)) {
      const info = await lstatIfExists(join(this.#path, name.slice(0, at)));
      if (info?.isSymbolicLink()) return name.slice(0, at);
    }
    return undefined;
  }
}
