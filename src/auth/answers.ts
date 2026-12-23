/** Short HTTP answers with the same headers and bodies as those of the original. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { parseUrl } from '../gotemplate/url.ts';

/** Answers with a plain text. */
export function sendError(response: ServerResponse, status: number, message: string): void {
  response.removeHeader('Content-Length');
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(`${message}\n`);
}

const ENTITIES = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&#34;'],
  ["'", '&#39;'],
]);

/** Makes a text safe inside HTML, attributes included. */
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ENTITIES.get(char) ?? char);

/** Sends the browser to another URL. A relative one starts at the path of the request. */
export function redirect(request: IncomingMessage, response: ServerResponse, url: string): void {
  const target = isRelative(url) ? absolutePath(request.url ?? '/', url) : url;
  // Header values must be ASCII.
  const location = target.replace(/[\u0080-\u{10ffff}]/gu, (char) => encodeURIComponent(char).toLowerCase());
  const isGet = request.method === 'GET';
  response.writeHead(303, {
    Location: location,
    ...((isGet || request.method === 'HEAD') && { 'Content-Type': 'text/html; charset=utf-8' }),
  });
  response.end(isGet ? `<a href="${escapeHtml(target)}">See Other</a>.\n\n` : undefined);
}

function isRelative(url: string): boolean {
  try {
    const { scheme, host } = parseUrl(url);
    return scheme === '' && host === '';
  } catch {
    return false;
  }
}

function absolutePath(requestTarget: string, url: string): string {
  const folder = requestTarget.replace(/\?.*$/s, '').replace(/[^/]*$/, '');
  const full = url.startsWith('/') ? url : folder + url;
  const at = full.indexOf('?');
  return at === -1 ? posix.normalize(full) : posix.normalize(full.slice(0, at)) + full.slice(at);
}
