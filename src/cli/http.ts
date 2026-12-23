/** HTTP requests to the API server and to identity providers. */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { ProviderRequest, ProviderResponse, SendRequest } from '../auth/index.ts';
import { endpointOf } from '../cluster/proxy.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { ARGO_CD_VERSION } from '../version.ts';
import type { Cli } from './cli.ts';
import { dial, type TlsSettings } from './dial.ts';

const TIMEOUT = 30_000;
const MAX_BODY = 16 * 1024 * 1024;

/** Makes a function that sends requests, each over its own connection. It does not follow redirects. */
export function createSender({ env, signal }: Cli, tls: TlsSettings): SendRequest {
  return async (request) => {
    const url = new URL(request.url);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]);
    let socket: Socket | undefined;
    try {
      if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new ArgoError('INVALID_ARGUMENT', `unsupported protocol scheme "${url.protocol.slice(0, -1)}"`);
      const { host, port } = endpointOf(url);
      socket = await dial({
        address: `${host.includes(':') ? `[${host}]` : host}:${port}`,
        tls: url.protocol === 'https:' ? tls : undefined,
        protocol: 'http/1.1',
        env,
        signal: limit,
      });
      return await exchange(url, request, socket, limit);
    } catch (error) {
      const reason = signal.aborted
        ? 'context canceled'
        : limit.aborted
          ? 'context deadline exceeded'
          : errorMessage(error);
      const verb = request.method === 'GET' ? 'Get' : 'Post';
      throw new ArgoError('UNAVAILABLE', `${verb} ${quote(request.url)}: ${reason}`, { cause: error });
    } finally {
      socket?.destroy();
    }
  };
}

function exchange(
  url: URL,
  { method, headers, body }: ProviderRequest,
  socket: Socket,
  signal: AbortSignal,
): Promise<ProviderResponse> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      method,
      path: url.pathname + url.search,
      headers: {
        'User-Agent': `argocd-client/v${ARGO_CD_VERSION}`,
        ...headers,
        Host: url.host,
        Connection: 'close',
        ...(method === 'POST' && { 'Content-Length': String(Buffer.byteLength(body ?? '')) }),
      },
      createConnection: () => socket,
      signal,
    });
    request.on('error', reject);
    request.once('response', (response) => {
      const { statusCode: status = 0, statusMessage = '', headers: answered } = response;
      readBody(response).then(
        (text) =>
          resolve({
            status,
            statusText: `${status} ${statusMessage}`,
            contentType: answered['content-type'] ?? '',
            location: answered.location,
            body: text,
          }),
        reject,
      );
    });
    request.end(body);
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ArgoError('UNAVAILABLE', 'the answer is too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
