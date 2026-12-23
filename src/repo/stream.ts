/** Source files that are sent as a stream of pieces of a tar archive. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { wrapCause } from '../settings/status-error.ts';
import { type Archive, unpackFile } from './tar.ts';
import type { ManifestRequest, ManifestRequestWithFiles } from './types.ts';

/** How {@link receiveArchive} saves files. */
export interface ReceiveOptions {
  /** SHA-256 of the archive, as the sender announced it. */
  checksum: string;
  /** Most bytes of the archive; `Infinity` for no limit. */
  maxSize: number;
  /** Most bytes of the unpacked files; `Infinity` for no limit. */
  maxExtractedSize: number;
  /** Gives files the permissions they have in the archive. */
  keepMode?: boolean;
  /** Message for a wrong checksum. */
  describeMismatch: (calculated: string) => string;
  signal?: AbortSignal | undefined;
}

/** Unpacks the archive that consists of the given pieces into a directory. */
export async function receiveArchive(
  pieces: AsyncIterable<Uint8Array>,
  directory: string,
  options: ReceiveOptions,
): Promise<void> {
  const { signal, maxExtractedSize, keepMode = false } = options;
  const temporary = await mkdtemp(join(tmpdir(), 'argocd-stream-'));
  try {
    const path = join(temporary, 'files.tar.gz');
    await savePieces(pieces, path, options).catch((error: unknown) => {
      throwIfAborted(signal);
      throw wrapCause('error receiving tgz file', error);
    });
    await unpackFile(path, directory, {
      isCompressed: true,
      maxSize: maxExtractedSize,
      keepMode,
      signal,
    }).catch((error: unknown) => {
      throwIfAborted(signal);
      throw wrapCause('error decompressing tgz file', error);
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function savePieces(
  pieces: AsyncIterable<Uint8Array>,
  path: string,
  options: ReceiveOptions,
): Promise<void> {
  const hash = createHash('sha256');
  let size = 0;
  const file = await open(path, 'wx', 0o600);
  try {
    for await (const piece of pieces) {
      throwIfAborted(options.signal);
      size += piece.length;
      if (size > options.maxSize) {
        throw new ArgoError('INVALID_ARGUMENT', `file exceeded max size of ${options.maxSize} bytes`);
      }
      hash.update(piece);
      await file.writeFile(piece);
    }
  } finally {
    await file.close();
  }
  const calculated = hash.digest('hex');
  if (calculated !== options.checksum) {
    throw new ArgoError('INVALID_ARGUMENT', options.describeMismatch(calculated));
  }
}

/** The pieces of an archive, of at most `size` bytes. */
export async function* archivePieces(archive: Archive, size = 64 * 1024): AsyncGenerator<Buffer> {
  for await (const piece of createReadStream(archive.path, { highWaterMark: size })) yield piece as Buffer;
}

/** The messages for `generateManifestWithFiles`: the request, then the checksum, then the files. */
export async function* manifestRequestParts(
  request: ManifestRequest,
  archive: Archive,
): AsyncGenerator<ManifestRequestWithFiles> {
  yield { request };
  yield { metadata: { checksum: archive.checksum, size: archive.size } };
  for await (const chunk of archivePieces(archive)) yield { chunk: { chunk } };
}

/** Limits for {@link receiveManifestRequest}, in bytes. */
export interface StreamLimits {
  maxSize: number;
  maxExtractedSize: number;
}

/** Receives the messages of {@link manifestRequestParts}: unpacks the files and returns the request and checksum. */
export async function receiveManifestRequest(
  parts: AsyncIterable<ManifestRequestWithFiles>,
  directory: string,
  limits: StreamLimits,
  signal?: AbortSignal,
): Promise<{ request: ManifestRequest; checksum: string }> {
  const iterator = parts[Symbol.asyncIterator]();
  try {
    const { request } = await nextHeader(iterator);
    if (!request) throw new ArgoError('INVALID_ARGUMENT', 'error getting stream request: request is nil');
    const { metadata } = await nextHeader(iterator);
    if (!metadata) throw new ArgoError('INVALID_ARGUMENT', 'error getting stream metadata: metadata is nil');
    const { checksum = '' } = metadata;
    const describeMismatch = (calculated: string): string =>
      `file checksum validation error: calc ${calculated} sent ${checksum}`;
    await receiveArchive(manifestPieces(iterator), directory, {
      checksum,
      ...limits,
      describeMismatch,
      signal,
    });
    return { request, checksum };
  } finally {
    await iterator.return?.();
  }
}

async function nextHeader(
  iterator: AsyncIterator<ManifestRequestWithFiles>,
): Promise<ManifestRequestWithFiles> {
  try {
    const result = await iterator.next();
    if (!result.done) return result.value;
  } catch (error) {
    throw wrapCause('failed to receive header', error);
  }
  throw new ArgoError('INVALID_ARGUMENT', 'failed to receive header: EOF');
}

async function* manifestPieces(
  iterator: AsyncIterator<ManifestRequestWithFiles>,
): AsyncGenerator<Uint8Array> {
  for (;;) {
    const result = await iterator.next().catch((error: unknown) => {
      throw wrapCause('stream Recv error', error);
    });
    if (result.done) return;
    const { chunk } = result.value;
    if (!chunk) throw new ArgoError('INVALID_ARGUMENT', 'stream request chunk is nil');
    yield chunk.chunk ?? new Uint8Array();
  }
}
