/** An HTTP server with fixed answers that notes the requests, like the one of the Go oracle. */
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';

/** An answer to requests with this method (GET by default) and this path, with or without its query. */
export interface Route {
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

const SHOWN_HEADERS = ['Authorization', 'Private-Token', 'X-Atlassian-Token', 'X-Amz-Target'];

export class MockServer {
  readonly #server: Server;
  readonly #routes: readonly Route[];
  /** The requests so far, with `{{server}}` for the URL of the server. */
  requests: string[] = [];
  url = '';

  private constructor(routes: readonly Route[]) {
    this.#routes = routes;
    this.#server = createServer((request, response) => {
      void this.#answer(request).then(({ status = 200, headers = {}, body = '' }) => {
        response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        response.end(this.show(body, false));
      });
    });
  }

  static async start(routes: readonly Route[]): Promise<MockServer> {
    const server = new MockServer(routes);
    server.#server.listen(0, '127.0.0.1');
    await once(server.#server, 'listening');
    server.url = `http://127.0.0.1:${(server.#server.address() as AddressInfo).port}`;
    return server;
  }

  /** Replaces the placeholder by the URL of the server, or the other way round. */
  show(value: string, isAnswer: boolean): string {
    if (!isAnswer) return value.replaceAll('{{server}}', this.url);
    return value.replaceAll(this.url, '{{server}}').replaceAll(this.url.slice('http://'.length), '{{host}}');
  }

  async #answer(request: IncomingMessage): Promise<Route> {
    const { method = '', url = '', headers } = request;
    const body = await text(request);
    let line = `${method} ${url}`;
    for (const name of SHOWN_HEADERS) {
      const value = headers[name.toLowerCase()];
      if (typeof value === 'string' && !/^(AWS4-HMAC|Bearer ey)/.test(value)) line += ` ${name}=${value}`;
    }
    this.requests.push(this.show(body === '' ? line : `${line} ${body}`, true));
    const target = String(headers['x-amz-target'] ?? '');
    const candidates = this.#routes.filter((route) => (route.method ?? 'GET') === method);
    return (
      this.#routes.find(
        (route) => route.method?.startsWith('AWS:') && target.endsWith(`.${route.method.slice(4)}`),
      ) ??
      candidates.find((route) => route.path === url) ??
      candidates.find((route) => route.path === url.split('?')[0]) ?? {
        status: 404,
        body: '{"message":"no such route"}',
      }
    );
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, 'close');
  }
}
