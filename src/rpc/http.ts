/** The interface of HTTP handlers, and what several of them need. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { ArgoError } from '../errors.ts';

/**
 * Answers an HTTP/1 request. It also gets requests to switch the protocol, for which it can call {@link hijack}. An
 * error that it throws becomes a response with status 500.
 */
export type HttpHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

/** A connection that a handler has taken over. */
export interface Hijacked {
  readonly socket: Duplex;
  /** What the client has already sent after its request. */
  readonly head: Buffer;
}

const upgrades = new WeakMap<ServerResponse, Hijacked>();

/** Remembers the connection of a request that asks for another protocol. */
export function offerUpgrade(response: ServerResponse, upgrade: Hijacked): void {
  upgrades.set(response, upgrade);
}

/** True when the client asks for another protocol and the handler may take over the connection. */
export const isUpgrade = (response: ServerResponse): boolean => upgrades.has(response);

/**
 * Takes over the connection of a request to switch the protocol, e.g. for `WebSocketServer.handleUpgrade` of `ws`.
 * The response must not be used any more. Throws FAILED_PRECONDITION for other requests.
 */
export function hijack(response: ServerResponse): Hijacked {
  const upgrade = upgrades.get(response);
  if (upgrade === undefined || response.socket === null || response.headersSent)
    throw new ArgoError('FAILED_PRECONDITION', 'the connection cannot be used for another protocol');
  upgrades.delete(response);
  response.detachSocket(response.socket);
  return upgrade;
}

/** Answers with a short text, as Go's `http.Error` does. */
export function respondText(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) return;
  // Node remembers the removal and would not add the right length.
  if (response.hasHeader('content-length')) response.removeHeader('content-length');
  response.statusCode = status;
  response.setHeader('content-type', 'text/plain; charset=utf-8');
  response.setHeader('x-content-type-options', 'nosniff');
  response.end(`${message}\n`);
}
