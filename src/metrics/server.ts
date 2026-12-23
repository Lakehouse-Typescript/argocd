/** Serves the metrics of a component to Prometheus, and tells Kubernetes whether the component is healthy. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { MetricsRegistry } from './registry.ts';

/** Longest time for a health check, in milliseconds. */
const HEALTH_TIMEOUT_MS = 10_000;

const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8; escaping=underscores';

/** What a {@link MetricsServer} serves. */
export interface MetricsServerOptions {
  /** What `/metrics` shows; without it, there is only the health check. */
  registry?: MetricsRegistry;
  /** Port to listen on; 0 picks a free one. */
  port: number;
  /** Address to listen on; all by default. */
  host?: string;
  /** Throws when the component is not healthy. With `full`, it should also check what the component depends on. */
  checkHealth?: (full: boolean, signal: AbortSignal) => Promise<void> | void;
  /** Throws while the component cannot do its work yet. With it, there is `/readyz` as well. */
  checkReady?: (full: boolean, signal: AbortSignal) => Promise<void> | void;
  logger?: Logger;
}

/** An HTTP server with `/metrics`, `/healthz` and `/readyz`. */
export class MetricsServer {
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(options: MetricsServerOptions): Promise<MetricsServer> {
    const { registry, port, host, checkReady, logger = silentLogger } = options;
    const { checkHealth = () => undefined } = options;
    const server = createServer((request, response) => {
      const [pathname, query] = (request.url ?? '').split('?', 2);
      const answer = (status: number, text: string, contentType = 'text/plain; charset=utf-8'): void => {
        response.writeHead(status, { 'Content-Type': contentType });
        response.end(text);
      };
      if (pathname === '/metrics' && registry !== undefined) {
        answer(200, registry.render(), CONTENT_TYPE);
        return;
      }
      const checks = pathname === '/readyz' ? checkReady : pathname === '/healthz' ? checkHealth : undefined;
      if (checks === undefined) {
        answer(404, '404 page not found\n');
        return;
      }
      const check = async (): Promise<void> => {
        const isFull = new URLSearchParams(query).get('full') === 'true';
        await checks(isFull, AbortSignal.timeout(HEALTH_TIMEOUT_MS));
      };
      check().then(
        () => answer(200, 'ok\n'),
        (error) => {
          // Anybody can ask, so the reason only goes to the log.
          logger.error(`Error serving health check request: ${errorMessage(error)}`);
          answer(503, '');
        },
      );
    });
    server.on('clientError', (_, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => logger.error(`Metrics server failed: ${errorMessage(error)}`));
    return new MetricsServer(server);
  }

  /** The port the server listens on. */
  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  /** Stops the server and drops open connections. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    await closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
