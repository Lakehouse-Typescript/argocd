/** Puts the HTTP side of the API server together: gRPC-Web, the REST API and the handlers for other paths. */
import type { ServerResponse } from 'node:http';
import { setTokenCookie } from '../auth/cookies.ts';
import { errorMessage, wrapError } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Dispatcher } from './dispatch.ts';
import { type GatewayOptions, gateway } from './gateway.ts';
import { GRPC_WEB_TYPE, grpcWebHandler } from './grpc-web.ts';
import { type HttpHandler, respondText } from './http.ts';
import type { ResponseHook } from './rest-response.ts';
import { httpsRedirect, router, underRootPath } from './router.ts';

/** Options of {@link apiHandlers}. */
export interface ApiHandlersOptions extends Omit<GatewayOptions, 'keepsEscapes'> {
  dispatcher: Dispatcher;
  /** Handlers by path, see {@link router}. `/` gets everything that nobody else wants. */
  handlers?: Readonly<Record<string, HttpHandler>>;
  /** Resolves when the server works; else `/healthz` answers with status 503. */
  checkHealth?: () => Promise<void> | void;
  /** Path below which everything is served, such as `argo-cd`. */
  rootPath?: string;
  /**
   * Content types that requests other than GET may have; by default only JSON. This keeps other web sites from sending
   * forms in the name of the user. An empty list allows all.
   */
  contentTypes?: readonly string[];
  logger?: Logger;
}

/** The handlers for HTTP/1 of {@link RpcServer}. */
export interface ApiHandlers {
  readonly http: HttpHandler;
  /** For connections without TLS when the server has a certificate. */
  readonly redirect: HttpHandler;
}

/** Makes the handlers of an API server. */
export function apiHandlers(options: ApiHandlersOptions): ApiHandlers {
  const { dispatcher, handlers = {}, rootPath = '', contentTypes = ['application/json'] } = options;
  const grpcWeb = grpcWebHandler(dispatcher, options);
  const rest = gateway(dispatcher, { ...options, keepsEscapes });
  const api: HttpHandler = (request, response) => {
    forbidCaching(response);
    if (
      request.method === 'GET' ||
      contentTypes.length === 0 ||
      isOneOf(contentTypes, request.headers['content-type'])
    )
      return rest(request, response);
    respondText(response, 415, 'Invalid content type');
    return undefined;
  };
  const health = { '/healthz': healthHandler(options) };
  const others = router({ '/api/': api, ...health, ...handlers });
  const http: HttpHandler = (request, response) =>
    request.headers['content-type'] === GRPC_WEB_TYPE
      ? grpcWeb(request, response)
      : others(request, response);
  return {
    http: underRootPath(rootPath, http, health),
    redirect: underRootPath(rootPath, httpsRedirect(rootPath), health),
  };
}

const isOneOf = (types: readonly string[], type = ''): boolean =>
  types.some((allowed) => allowed.toLowerCase() === type.toLowerCase());

/** Paths whose segments can be URLs or the names of clusters. */
const ESCAPED = /\/api\/v1\/(?:clusters|(?:write-)?repositories|(?:write-)?repocreds)\/[^/]/;

/** The services get these segments as they are in the URL; `unescapeUrls` resolves the escapes. */
const keepsEscapes = (path: string): boolean => ESCAPED.test(path);

/** Tells browsers and proxies not to keep a response. */
export function forbidCaching(response: ServerResponse): void {
  response.setHeader('expires', 'Thu, 01 Jan 1970 00:00:00 UTC');
  response.setHeader('cache-control', 'no-cache, private, max-age=0');
  response.setHeader('pragma', 'no-cache');
  response.setHeader('x-accel-expires', '0');
}

function healthHandler({ checkHealth, logger }: ApiHandlersOptions): HttpHandler {
  return async (_request, response) => {
    try {
      await checkHealth?.();
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('ok\n');
    } catch (error) {
      logger?.error('Error serving health check request', {
        component: 'healthcheck',
        error: errorMessage(error),
      });
      response.writeHead(503);
      response.end();
    }
  };
}

const SESSION_METHODS = ['/session.SessionService/Create', '/session.SessionService/Delete'];

/** Metadata with which an interceptor gives the user a new session token. */
export const RENEW_TOKEN = 'renew-token';

/** Gives browsers their session token as a cookie: after a login, and when an interceptor has set {@link RENEW_TOKEN}. */
export function tokenCookies(options: {
  readonly baseHref: string;
  readonly isSecure: boolean;
}): ResponseHook {
  return (response, call, message) => {
    if (SESSION_METHODS.includes(call.method.path)) {
      const { token = '' } = message as { token?: string };
      try {
        setTokenCookie(response, token, options);
      } catch (error) {
        throw wrapError('error setting token cookie from session response', error);
      }
      return;
    }
    const token = call.headers.get(RENEW_TOKEN);
    if (token !== undefined) setTokenCookie(response, token, options);
  };
}
