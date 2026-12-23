/** Serves the web user interface. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Logger } from '../../log.ts';
import { compressedBody } from '../../rpc/compression.ts';
import { forbidCaching, type HttpHandler, respondText } from '../../rpc/index.ts';
import { rawPath, unescapePath } from '../../rpc/url.ts';
import { type OpenFile, openInside, sendFile } from './files.ts';

/** Where the files are and with which headers they are sent. */
export interface StaticFilesOptions {
  /** The directory with the user interface and its `index.html`. */
  readonly uiAssets: string | undefined;
  /** A directory with more files, used for those that the user interface does not have. */
  readonly staticAssets: string | undefined;
  readonly baseHref: string;
  /** `X-Frame-Options`; none if empty. */
  readonly frameOptions: string;
  /** `Content-Security-Policy`; none if empty. */
  readonly contentSecurityPolicy: string;
  readonly gzip: boolean;
  readonly logger: Logger;
}

/** Scripts whose names have a hash of their contents. They never change. */
const HASHED_SCRIPT = /^[\w-]+\.[0-9a-f]{20}(\.chunk)?\.js$/;

/** The page with links that work below another path than `/`. */
export function withBaseHref(page: string, baseHref: string): string {
  const path = baseHref.replace(/^\/+/, '').replace(/\/+$/, '');
  if (path === '') return page;
  const escaped = path.replace(/[&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);
  return page.replace(/<base href="(.*?)">/g, () => `<base href="/${escaped}/">`);
}

const acceptsPage = ({ headers, method }: IncomingMessage): boolean =>
  (method === 'GET' || method === 'HEAD') &&
  (headers.accept ?? '').split(',').some((type) => type === 'text/html' || type === 'html');

/**
 * Makes the handler for all paths that nothing else wants. Browsers that ask for a page and not for a file get the
 * application, which then looks at the path itself.
 */
export function createStaticFilesHandler(options: StaticFilesOptions): HttpHandler {
  const { uiAssets, staticAssets, baseHref, frameOptions, contentSecurityPolicy, gzip } = options;
  const roots = [uiAssets, staticAssets].filter((root) => root !== undefined && root !== '') as string[];
  const headers: [string, string][] = [
    ['x-frame-options', frameOptions],
    ['content-security-policy', contentSecurityPolicy],
    ['x-xss-protection', '1'],
    // Keeps search engines away.
    ['x-robots-tag', 'noindex, nofollow'],
  ];

  let page: Promise<string> | undefined;
  const readPage = (): Promise<string> => {
    page ??= readFile(join(uiAssets ?? '', 'index.html'), 'utf8').then((text) =>
      withBaseHref(text, baseHref),
    );
    // Tries again with the next request.
    page.catch(() => {
      page = undefined;
    });
    return page;
  };

  const sendPage = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    forbidCaching(response);
    let text: string;
    try {
      if (uiAssets === undefined) throw new Error('no directory');
      text = await readPage();
    } catch {
      respondText(response, 404, 'The web user interface is not installed');
      return;
    }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    const body = gzip ? compressedBody(request, response) : response;
    body.end(text);
  };

  const find = async (path: string): Promise<OpenFile | undefined> => {
    for (const root of roots) {
      const file = await openInside(root, path);
      if (file !== undefined) return file;
    }
    return undefined;
  };

  return async (request, response) => {
    for (const [name, value] of headers) if (value !== '') response.setHeader(name, value);
    const path = unescapePath(rawPath(request));
    const isPage = path === '/' || path === '/index.html';
    const file = isPage ? undefined : await find(path);
    if (file === undefined && (isPage || acceptsPage(request))) return sendPage(request, response);
    if (HASHED_SCRIPT.test(path.slice(path.lastIndexOf('/') + 1)))
      response.setHeader(
        'cache-control',
        file === undefined ? 'no-cache' : 'public, max-age=31536000, immutable',
      );
    if (file !== undefined) return sendFile(request, response, file, { gzip });
    respondText(response, 404, '404 page not found');
    return undefined;
  };
}
