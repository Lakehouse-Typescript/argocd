/** Compresses the bodies of HTTP responses. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Writable } from 'node:stream';
import { constants, createGzip } from 'node:zlib';

/**
 * The stream for the body of a response: compressed with gzip when the client accepts that, else the response itself.
 * Call it before the headers are sent. With `isLive` every write reaches the client at once.
 */
export function compressedBody(
  request: IncomingMessage,
  response: ServerResponse,
  { isLive = false } = {},
): Writable {
  response.appendHeader('vary', 'Accept-Encoding');
  const accepted = String(request.headers['accept-encoding'] ?? '').split(',');
  if (!accepted.some((encoding) => encoding.trim() === 'gzip')) return response;
  response.setHeader('content-encoding', 'gzip');
  response.removeHeader('content-length');
  const body = createGzip({ flush: isLive ? constants.Z_SYNC_FLUSH : constants.Z_NO_FLUSH });
  response.once('close', () => body.destroy());
  body.on('error', () => response.destroy());
  body.pipe(response);
  return body;
}
