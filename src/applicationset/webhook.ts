/** Receives webhook events and has the ApplicationSets refreshed that they concern. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApplicationSet } from '../api/types.ts';
import { escapeHtml, sendError } from '../auth/answers.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { WebhookSecrets } from '../settings/index.ts';
import type { SettingsManager } from '../settings/manager.ts';
import type { WebhookEvent } from '../webhook/events.ts';
import {
  isAzureDevOpsEvent,
  isGitHubEvent,
  isGitLabEvent,
  parseAzureDevOpsEvent,
  parseGitHubEvent,
  parseGitLabEvent,
} from '../webhook/providers.ts';
import { isGitHubPackageEvent, parseGitHubPackageEvent } from '../webhook/registries.ts';
import { readWebhookRequest, type WebhookRequest } from '../webhook/request.ts';
import type { GeneratorServices } from './generators/index.ts';
import { type ChangeTest, changeTest, isConcerned } from './webhook-generators.ts';

/** Events that may wait. */
const QUEUE_SIZE = 50_000;
const MEBIBYTE = 1024 * 1024;

/** What the handler needs of a controller. An `ApplicationSetController` fits. */
export interface WebhookTarget {
  readonly services: GeneratorServices;
  /** The ApplicationSets that the controller looks after. */
  appSets(): Iterable<ApplicationSet>;
  /** Has the controller look at the sources of an ApplicationSet again. */
  requestRefresh(appSet: ApplicationSet, signal: AbortSignal): Promise<void>;
}

/** Options of {@link WebhookHandler}. */
export interface WebhookHandlerOptions {
  controller: WebhookTarget;
  /** Has the secrets of the senders and the largest size of an event. */
  settings: Pick<SettingsManager, 'getSettings' | 'getMaxWebhookPayloadSize'>;
  /** Events to work on at the same time; 50 by default. */
  parallelism?: number;
  logger?: Logger;
}

/** Answers webhook requests at once and works on the events afterwards. */
export class WebhookHandler {
  readonly #options: WebhookHandlerOptions;
  readonly #logger: Logger;
  readonly #waiting: ChangeTest[] = [];
  readonly #workers = new Set<Promise<void>>();
  readonly #stop = new AbortController();
  #isClosed = false;

  constructor(options: WebhookHandlerOptions) {
    this.#options = options;
    this.#logger = (options.logger ?? silentLogger).with({ component: 'applicationset-webhook' });
  }

  /** Answers a request. Never throws. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      await this.#handle(request, response);
    } catch (error) {
      this.#logger.error(`Webhook processing failed: ${errorMessage(error)}`);
      if (response.headersSent) response.destroy();
      else sendError(response, 500, 'Webhook processing failed');
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parse = parserOf(request);
    if (!parse) {
      this.#logger.debug('Ignoring unknown webhook event');
      sendError(response, 400, 'Unknown webhook event');
      return;
    }
    const { settings } = this.#options;
    const { webhookSecrets } = settings.getSettings();
    const maxBytes = settings.getMaxWebhookPayloadSize();
    let message: WebhookRequest;
    try {
      message = await readWebhookRequest(request, maxBytes);
    } catch (error) {
      this.#logger.warn(`Webhook processing failed: ${errorMessage(error)}`);
      response.setHeader('Connection', 'close');
      const limit = maxBytes / MEBIBYTE;
      sendError(response, 400, `Webhook processing failed: payload must be valid JSON under ${limit} MB`);
      return;
    }
    let event: WebhookEvent;
    try {
      event = parse(message, webhookSecrets);
    } catch (error) {
      const reason = errorMessage(error);
      this.#logger.info(`Webhook processing failed: ${reason}`);
      const status = message.method === 'POST' ? 400 : 405;
      sendError(response, status, `Webhook processing failed: ${escapeHtml(reason)}`);
      return;
    }
    if (this.#accept(event)) {
      response.writeHead(200).end();
      return;
    }
    this.#logger.info('Queue is full, discarding webhook payload');
    sendError(response, 503, 'Queue is full, discarding webhook payload');
  }

  /** Returns false when too many events wait already. */
  #accept(event: WebhookEvent): boolean {
    const isChanged = changeTest(event, this.#logger);
    if (!isChanged) return true;
    if (this.#isClosed || this.#waiting.length >= QUEUE_SIZE) return false;
    this.#waiting.push(isChanged);
    const { parallelism = 50 } = this.#options;
    if (this.#workers.size < parallelism) {
      const worker = this.#work().finally(() => this.#workers.delete(worker));
      this.#workers.add(worker);
    }
    return true;
  }

  async #work(): Promise<void> {
    const { signal } = this.#stop;
    for (let next = this.#waiting.shift(); next && !signal.aborted; next = this.#waiting.shift()) {
      try {
        await this.#refresh(next, signal);
      } catch (error) {
        if (!signal.aborted) this.#logger.error(`Webhook processing failed: ${errorMessage(error)}`);
      }
    }
  }

  async #refresh(isChanged: ChangeTest, signal: AbortSignal): Promise<void> {
    const { controller } = this.#options;
    // The list may change while generators run.
    for (const appSet of [...controller.appSets()]) {
      const { name = '', namespace = '' } = appSet.metadata;
      if (!(await isConcerned(isChanged, { ...controller.services, appSet, signal }))) continue;
      try {
        await controller.requestRefresh(appSet, signal);
        this.#logger.info(`refresh ApplicationSet ${namespace}/${name} from webhook`);
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error(`Failed to refresh ApplicationSet '${name}' for controller reprocessing`, {
          error: errorMessage(error),
        });
      }
    }
  }

  /** Works on the events that still wait and then returns; when the signal is aborted, it gives up on them. */
  async close(signal?: AbortSignal): Promise<void> {
    this.#isClosed = true;
    const stop = (): void => this.#stop.abort(signal?.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      while (this.#workers.size > 0) await Promise.all(this.#workers);
    } finally {
      signal?.removeEventListener('abort', stop);
      this.#stop.abort();
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

type Parse = (request: WebhookRequest, secrets: WebhookSecrets) => WebhookEvent;

/** Finds out from its headers who has sent a request. */
function parserOf({ headers }: Pick<WebhookRequest, 'headers'>): Parse | undefined {
  if (isGitHubPackageEvent({ headers }))
    return (request, { github }) => parseGitHubPackageEvent(request, { secret: github });
  if (isGitHubEvent({ headers }))
    return (request, { github }) => parseGitHubEvent(request, { secret: github, pullRequests: true });
  if (isGitLabEvent({ headers }))
    return (request, { gitlab }) => parseGitLabEvent(request, { secret: gitlab, pullRequests: true });
  if (isAzureDevOpsEvent({ headers }))
    return (request, { azureDevOpsUsername: username, azureDevOpsPassword: password }) =>
      parseAzureDevOpsEvent(request, { username, password });
  return undefined;
}

/** Options of {@link WebhookServer}. */
export interface WebhookServerOptions {
  handler: Pick<WebhookHandler, 'handle'>;
  /** Port to listen on, 7000 in the original; 0 picks a free one. */
  port: number;
  /** Address to listen on; all by default. */
  host?: string;
  logger?: Logger;
}

/** An HTTP server that gives requests for `/api/webhook` to a handler. */
export class WebhookServer {
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start({
    handler,
    port,
    host,
    logger = silentLogger,
  }: WebhookServerOptions): Promise<WebhookServer> {
    const server = createServer((request, response) => {
      const [path] = (request.url ?? '').split('?', 1);
      if (path === '/api/webhook') void handler.handle(request, response);
      else sendError(response, 404, '404 page not found');
    });
    server.on('clientError', (_, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => logger.error(`Webhook server failed: ${errorMessage(error)}`));
    return new WebhookServer(server);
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
