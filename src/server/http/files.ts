/** Sends files over HTTP. */
import { constants } from 'node:fs';
import { type FileHandle, open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { compressedBody } from '../../rpc/compression.ts';
import { respondText } from '../../rpc/index.ts';

/** An open regular file. The one that opened it must close it. */
export interface OpenFile {
  readonly handle: FileHandle;
  readonly size: number;
  readonly modified: Date;
  /** The media type, by the extension of the name. */
  readonly type: string;
}

const TYPES: Readonly<Record<string, string>> = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.eot': 'application/vnd.ms-fontobject',
  '.gif': 'image/gif',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xml': 'text/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
};

/** Media types that become much smaller when compressed. */
const isText = (type: string): boolean => /^text\/|json$|xml$|wasm$/.test(type);

/** Opens a regular file; `undefined` when there is none or it may not be read. */
export async function openFile(path: string): Promise<OpenFile | undefined> {
  let handle: FileHandle | undefined;
  try {
    // A pipe would block until somebody writes to it.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = await handle.stat();
    const type = TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
    if (stats.isFile()) return { handle, size: stats.size, modified: stats.mtime, type };
  } catch {
    // Not there for the client.
  }
  await handle?.close();
  return undefined;
}

/**
 * Opens the file with a path that a user has given. Files outside of `root` are not found, also when a link leads
 * there.
 */
export async function openInside(root: string, path: string): Promise<OpenFile | undefined> {
  const parts = path.split('/').filter((part) => part !== '');
  if (parts.some((part) => part === '.' || part === '..' || part.includes('\0') || part.includes(sep)))
    return undefined;
  try {
    const folder = await realpath(root);
    const file = await realpath([folder, ...parts].join(sep));
    return file.startsWith(folder.endsWith(sep) ? folder : folder + sep) ? await openFile(file) : undefined;
  } catch {
    return undefined;
  }
}

/** First and last byte that the client wants; `null` when the file does not have them. */
function rangeOf(request: IncomingMessage, size: number): [number, number] | null | undefined {
  // Only downloads that go on after a break use this, and they want one range.
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  if (match === null || request.headers['if-range'] !== undefined) return undefined;
  const [, start = '', end = ''] = match;
  if (start === '' && end === '') return undefined;
  if (start === '') return Number(end) === 0 ? null : [Math.max(size - Number(end), 0), size - 1];
  if (Number(start) >= size || (end !== '' && Number(end) < Number(start))) return null;
  return [Number(start), end === '' ? size - 1 : Math.min(Number(end), size - 1)];
}

/** Sends a file, a part of it, or only that the client already has it. Closes the file. */
export async function sendFile(
  request: IncomingMessage,
  response: ServerResponse,
  { handle, size, modified, type }: OpenFile,
  { gzip }: { readonly gzip: boolean },
): Promise<void> {
  try {
    response.setHeader('last-modified', modified.toUTCString());
    const known = Date.parse(request.headers['if-modified-since'] ?? '');
    if (Math.floor(modified.getTime() / 1000) * 1000 <= known) {
      response.writeHead(304).end();
      return;
    }
    response.setHeader('accept-ranges', 'bytes');
    const range = rangeOf(request, size);
    if (range === null) {
      for (const name of ['last-modified', 'accept-ranges']) response.removeHeader(name);
      response.setHeader('content-range', `bytes */${size}`);
      respondText(response, 416, 'invalid range: failed to overlap');
      return;
    }
    const [start, end] = range ?? [0, size - 1];
    response.setHeader('content-type', type);
    response.setHeader('content-length', end - start + 1);
    if (range !== undefined) {
      response.statusCode = 206;
      response.setHeader('content-range', `bytes ${start}-${end}/${size}`);
    }
    if (request.method === 'HEAD' || size === 0) {
      response.end();
      return;
    }
    const body = gzip && range === undefined && isText(type) ? compressedBody(request, response) : response;
    await pipeline(handle.createReadStream({ start, end, autoClose: false }), body);
  } catch (error) {
    // A client that leaves is not a problem of the server.
    if (!response.destroyed) throw error;
  } finally {
    await handle.close();
  }
}
