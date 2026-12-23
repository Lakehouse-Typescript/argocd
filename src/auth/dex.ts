/** The bundled Dex server: how to reach it, and the way for browsers to it through this server. */
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { posix } from 'node:path';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type HttpClientOptions, tlsOptions } from './http-client.ts';

/** Where the bundled Dex is and which certificate it has. */
export interface DexConnection {
  /** Host and port, or a URL. */
  readonly address: string;
  /** `undefined` for a connection without TLS. */
  readonly tls?: {
    /** The only certificate to accept, as DER, with the certificates that signed it, as PEM; else any is good. */
    readonly strict?: { readonly ca: string; readonly certificate: Uint8Array };
  };
}

function urlOf({ address, tls }: DexConnection): URL {
  return new URL(address.includes('://') ? address : `${tls ? 'https' : 'http'}://${address}`);
}

/** Options to reach Dex directly, although its tokens and URLs name the public address of this server. */
export function dexClientOptions(dex: DexConnection): HttpClientOptions {
  const strict = dex.tls?.strict;
  return {
    server: urlOf(dex),
    // The connection stays within the cluster, and Dex makes its own certificate by default.
    ...(dex.tls && {
      tls: strict ? { ca: strict.ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    }),
    ...(strict && { pinnedCertificate: strict.certificate }),
  };
}

/** Headers for one connection only, which must not be passed on, and those that name the client. */
const DROPPED = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

/** The headers to pass on, with names as they came. */
function passedHeaders({ headers, rawHeaders }: IncomingMessage): [string, string][] {
  const named = new Set(
    (headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((name) => name.trim()),
  );
  const passed: [string, string][] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const [name = '', value = ''] = rawHeaders.slice(index, index + 2);
    const key = name.toLowerCase();
    if (!DROPPED.has(key) && !named.has(key)) passed.push([name, value]);
  }
  return passed;
}

const TIMEOUT_MS = 60_000;
const MAX_ERROR = 64 * 1024;

/** Logs why Dex failed, as users only see that something went wrong. */
async function reportFailure(incoming: IncomingMessage, logger: Logger): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of incoming as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_ERROR) break;
    }
  } catch {
    // The part that came is still worth a line.
  }
  logger.error(`received error from dex: ${Buffer.concat(chunks).toString('utf8')}`, { security: 2 });
}

/** The handler of `/api/dex`, which passes requests on to Dex. Their URLs must not have the base path anymore. */
export function createDexProxy(
  dex: DexConnection,
  baseHref: string,
  logger: Logger = silentLogger,
): (request: IncomingMessage, response: ServerResponse) => void {
  const server = urlOf(dex);
  const send = server.protocol === 'https:' ? httpsRequest : httpRequest;
  const options = server.protocol === 'https:' ? tlsOptions(dexClientOptions(dex)) : {};
  return (request, response) => {
    const headers = passedHeaders(request).filter(([name]) => name.toLowerCase() !== 'host');
    const outgoing = send(server, {
      ...options,
      method: request.method,
      path: `${baseHref.replace(/\/$/, '')}${request.url ?? '/'}`,
      headers: [['Host', server.host], ...headers].flat(),
      timeout: TIMEOUT_MS,
    });
    const fail = (error: unknown): void => {
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      logger.error(`http: proxy error: ${errorMessage(error)}`);
      response.writeHead(502).end();
    };
    outgoing.on('timeout', () => outgoing.destroy(new Error('timeout')));
    outgoing.on('error', fail);
    outgoing.on('response', (incoming) => {
      incoming.on('error', fail);
      if (incoming.statusCode === 500) {
        void reportFailure(incoming, logger);
        const headersLeft = passedHeaders(incoming).filter(
          ([name]) => !/^(?:content-length|location)$/i.test(name),
        );
        const location = `${posix.join(baseHref, 'login')}?has_sso_error=true`;
        response
          .writeHead(303, [...headersLeft, ['Content-Length', '0'], ['Location', location]].flat())
          .end();
        return;
      }
      response.writeHead(incoming.statusCode ?? 502, passedHeaders(incoming).flat());
      incoming.pipe(response);
    });
    response.on('close', () => outgoing.destroy());
    request.on('error', () => outgoing.destroy());
    request.pipe(outgoing);
  };
}
