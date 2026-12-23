/** A webhook request whose body has been read, and how to find out that it comes from the right sender. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ArgoError, isArgoError } from '../errors.ts';

/** A webhook request whose body has been read. */
export interface WebhookRequest {
  readonly method: string;
  /** Path and query. Only Docker Hub needs it. */
  readonly url?: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** Message of the error for a body that is empty or larger than allowed. */
export const PAYLOAD_ERROR = 'error parsing payload';

export const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
export const refused = (message: string): ArgoError => new ArgoError('UNAUTHENTICATED', message);

/**
 * Reads the body of a request. Throws INVALID_ARGUMENT with {@link PAYLOAD_ERROR} when it has more than `maxBytes`; the
 * connection has to be closed then, because the rest is not read.
 */
export async function readWebhookRequest(
  request: IncomingMessage,
  maxBytes: number,
): Promise<WebhookRequest> {
  if (Number(request.headers['content-length'] ?? 0) > maxBytes) throw invalid(PAYLOAD_ERROR);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Without `destroyOnReturn` there would be no connection left for the answer.
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw invalid(PAYLOAD_ERROR);
      chunks.push(chunk);
    }
  } catch (error) {
    throw isArgoError(error) ? error : new ArgoError('INVALID_ARGUMENT', PAYLOAD_ERROR, { cause: error });
  }
  const { method = '', url = '', headers } = request;
  return { method, url, headers, body: Buffer.concat(chunks) };
}

/** A header that the sender should send only once; empty when it is missing. */
export function headerOf({ headers }: Pick<WebhookRequest, 'headers'>, name: string): string {
  const value = headers[name.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/** A parameter of the query; empty when it is missing. */
export const parameterOf = ({ url = '' }: Pick<WebhookRequest, 'url'>, name: string): string =>
  new URLSearchParams(url.replace(/^[^?]*\??/, '')).get(name) ?? '';

/** Compares two secrets in a time that says nothing about them. Node.js reads headers as Latin-1. */
export function isSameSecret(sent: string, expected: string, encoding: BufferEncoding = 'latin1'): boolean {
  const hash = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();
  return timingSafeEqual(hash(Buffer.from(sent, encoding)), hash(Buffer.from(expected)));
}

/** True when a signature in hexadecimal digits was made with the secret. */
export const isSignedWith = (secret: string, body: Buffer, signature: string): boolean =>
  isSameSecret(signature, createHmac('sha256', secret).update(body).digest('hex'));

/** Throws unless the request is a POST. */
export function checkMethod({ method }: WebhookRequest): void {
  if (method !== 'POST') throw invalid('invalid HTTP Method');
}

/** The body. Throws when it is empty, which also stands for a body that was too large. */
export function contentOf({ body }: WebhookRequest): Buffer {
  if (body.length === 0) throw invalid(PAYLOAD_ERROR);
  return body;
}
