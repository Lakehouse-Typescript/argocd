/** Chooses the handler for an HTTP request by its path, as Go's `http.ServeMux` does. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ArgoError } from '../errors.ts';
import { type HttpHandler, respondText } from './http.ts';
import { rawPath, rawQuery } from './url.ts';

/**
 * Sends requests to handlers by path. A path that ends in `/` stands for everything below it; the longest path that
 * fits wins. Paths with `..`, `//` and the like are redirected to the plain form.
 */
export function router(handlers: Readonly<Record<string, HttpHandler>>): HttpHandler {
  const known = new Map(Object.entries(handlers));
  const folders = [...known].filter(([path]) => path.endsWith('/')).sort(([a], [b]) => b.length - a.length);
  return (request, response) => {
    const path = rawPath(request);
    const clean = cleanPath(path);
    const target = known.has(clean) || !known.has(`${clean}/`) ? clean : `${clean}/`;
    if (target !== path) {
      const query = rawQuery(request);
      redirect(request, response, query === '' ? target : `${target}?${query}`);
      return undefined;
    }
    const handler = known.get(path) ?? folders.find(([folder]) => path.startsWith(folder))?.[1];
    if (handler !== undefined) return handler(request, response);
    respondText(response, 404, '404 page not found');
    return undefined;
  };
}

function cleanPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  const isFolder = path.endsWith('/') && parts.length > 0;
  return `/${parts.join('/')}${isFolder ? '/' : ''}`;
}

/** Sends the client to another URL with status 307, which keeps method and body. */
export function redirect(request: IncomingMessage, response: ServerResponse, location: string): void {
  const isRead = request.method === 'GET' || request.method === 'HEAD';
  // Characters that are not ASCII came as Latin-1 from Node.
  const target = location.replace(
    /[^!-~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`,
  );
  response.writeHead(307, {
    location: target,
    ...(isRead && { 'content-type': 'text/html; charset=utf-8' }),
  });
  response.end(isRead ? `<a href="${escapeHtml(target)}">Temporary Redirect</a>.\n\n` : '');
}

const HTML: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&#34;',
  "'": '&#39;',
};
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => HTML[char] ?? char);

/** The prefix of all paths: `/argo-cd` for `argo-cd/`, or empty. */
const prefixOf = (rootPath: string): string => {
  const inner = rootPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!/^[\w.~/-]*$/.test(inner)) throw new ArgoError('INVALID_ARGUMENT', `invalid root path ${rootPath}`);
  return inner === '' ? '' : `/${inner}`;
};

/**
 * Serves a handler below a path, which the handler does not see. `outside` has the handlers for other paths. Without a
 * root path only `handler` is used.
 */
export function underRootPath(
  rootPath: string,
  handler: HttpHandler,
  outside: Readonly<Record<string, HttpHandler>> = {},
): HttpHandler {
  const prefix = prefixOf(rootPath);
  if (prefix === '') return handler;
  const inside: HttpHandler = (request, response) => {
    const query = rawQuery(request);
    request.url = `${rawPath(request).slice(prefix.length)}${query === '' ? '' : `?${query}`}`;
    return handler(request, response);
  };
  return router({ ...outside, [`${prefix}/`]: inside });
}

/** Sends clients that do not use TLS to the same URL with `https`. The root path is put before the path again. */
export function httpsRedirect(rootPath = ''): HttpHandler {
  const prefix = prefixOf(rootPath);
  return (request, response) => {
    const host = request.headers.host ?? '';
    if (!/^[\w.:[\]-]+$/.test(host)) {
      respondText(response, 400, '400 Bad Request');
      return;
    }
    const query = rawQuery(request);
    redirect(
      request,
      response,
      `https://${host}${prefix}${rawPath(request)}${query === '' ? '' : `?${query}`}`,
    );
  };
}
