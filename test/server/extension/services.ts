/** Services for extensions, which say what requests have reached them. */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse, request as sendRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { stringifyJson } from '../../../src/json/index.ts';

/** Differ because the servers have different ports and HTTP clients. */
const NOT_COMPARED = ['accept-encoding', 'connection', 'host'];

/** What a service has seen of a request. */
function describe(name: string, request: IncomingMessage, body: Buffer): object {
  const headers: [string, string][] = [];
  const { rawHeaders } = request;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const [key = '', value = ''] = rawHeaders.slice(index, index + 2);
    if (NOT_COMPARED.includes(key.toLowerCase())) continue;
    headers.push([key, value.replace(/^127\.0\.0\.1:\d+$/, '<server>')]);
  }
  headers.sort(([a], [b]) => (a < b ? -1 : 1));
  const { method, url } = request;
  return { name, method, url, headers, body: body.length > 1000 ? body.length : body.toString('utf8') };
}

async function answer(name: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  const path = request.url ?? '';
  if (path === '/refused') {
    // Without reading the body.
    response.writeHead(413, { connection: 'close' }).end('too much');
    return;
  }
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  const text = stringifyJson(describe(name, request, Buffer.concat(chunks)));
  if (path === '/broken') {
    request.socket.destroy();
  } else if (path === '/half') {
    response.writeHead(200, { 'content-length': 100 });
    response.write('half');
    setTimeout(() => request.socket.destroy(), 50);
  } else if (path === '/parts') {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: 1\n\n');
    setTimeout(() => response.end('data: 2\n\n'), 100);
  } else if (path === '/gzip') {
    const accepted = request.headers['accept-encoding']?.includes('gzip') ?? false;
    response.writeHead(200, {
      'content-type': 'text/plain',
      ...(accepted && { 'content-encoding': 'gzip' }),
    });
    response.end(accepted ? gzipSync('plain') : 'plain');
  } else if (path === '/headers') {
    response.writeHead(418, 'Something else', [
      ...['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'X-Text', Buffer.from('ä').toString('latin1')],
      ...['Connection', 'keep-alive, X-Hop', 'X-Hop', '1', 'Keep-Alive', 'timeout=100', 'Upgrade', 'h2c'],
      ...[
        'Proxy-Authenticate',
        'Basic',
        'Location',
        'http://elsewhere.example.com/',
        'Content-Type',
        'text/x',
      ],
    ]);
    response.end('body');
  } else if (path === '/empty') response.writeHead(204).end();
  else response.writeHead(200, { 'content-type': 'application/json' }).end(text);
}

/** Starts a service with a name. Returns its address. */
export async function startService(t: TestContext, name: string): Promise<string> {
  const server = createServer((request, response) => {
    answer(name, request, response).catch(() => response.destroy());
  });
  // Speaks no real protocol: it sends everything back in capital letters.
  server.on('upgrade', (request, socket) => {
    const key = `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    const accept = createHash('sha1').update(key).digest('base64');
    if (request.url === '/refused') {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/x\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno',
      );
      return;
    }
    const protocol = request.url === '/other' ? 'other' : 'websocket';
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${protocol}\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.write(stringifyJson(describe(name, request, Buffer.alloc(0))));
    socket.on('data', (chunk: Buffer) => {
      if (chunk.includes('bye')) socket.end('BYE');
      else socket.write(chunk.toString('utf8').toUpperCase());
    });
    socket.on('end', () => socket.end());
    socket.on('error', () => undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Everything about an answer, for what `send` leaves out. */
export interface FullAnswer {
  readonly status: number | undefined;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
  readonly isComplete: boolean;
}

/** Sends a request with a body in parts and returns everything about the answer. */
export function exchange(
  url: string,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: Record<string, string | string[]>;
    readonly parts?: readonly (string | Buffer)[];
  },
): Promise<FullAnswer> {
  const { hostname, port } = new URL(url);
  const { method = 'GET', path, headers = {}, parts = [] } = options;
  return new Promise((resolve, reject) => {
    const request = sendRequest({ hostname, port, method, path, headers, agent: false });
    request.on('response', (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString('latin1');
      });
      response.on('error', () => undefined);
      response.on('close', () => {
        const all: [string, string][] = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          const [name = '', value = ''] = response.rawHeaders.slice(index, index + 2);
          if (!['Date', 'Connection', 'Keep-Alive'].includes(name)) all.push([name, value]);
        }
        const { statusCode, complete } = response;
        all.sort(([a], [b]) => (a < b ? -1 : 1));
        resolve({ status: statusCode, headers: all, body, isComplete: complete });
      });
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('no answer')));
    for (const part of parts) request.write(part);
    request.end();
  });
}
