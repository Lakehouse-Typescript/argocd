/** Receives the webhooks of repositories and registries for the API server. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorMessage, isArgoError } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { respondText } from '../rpc/http.ts';
import type { SettingsManager } from '../settings/index.ts';
import type { WebhookEvent } from './events.ts';
import { webhookSenderOf } from './parse.ts';
import { Refresher, type RefresherOptions } from './refresh.ts';
import { PAYLOAD_ERROR, readWebhookRequest, type WebhookRequest } from './request.ts';
import { TaskPool } from './task-pool.ts';

/** Events that may wait. */
const QUEUE_SIZE = 50_000;
const MEBIBYTE = 1024 * 1024;
/** Marks a log line as important for the security of the installation, in the words of the original. */
const SECURITY = { security: 3 };

/** Options of {@link WebhookHandler}. */
export interface WebhookHandlerOptions extends Omit<RefresherOptions, 'settings' | 'metrics' | 'logger'> {
  readonly settings: RefresherOptions['settings'] &
    Pick<SettingsManager, 'getSettings' | 'getMaxWebhookPayloadSize'>;
  /** Events to work on at the same time; 50 by default. */
  readonly parallelism?: number;
  /** Requests for refreshes at the same time; 20 by default. */
  readonly refreshWorkers?: number;
  /** Gets the metrics of the handler. */
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
}

/** Answers `/api/webhook` at once and works on the events afterwards. */
export class WebhookHandler implements AsyncDisposable {
  readonly #settings: WebhookHandlerOptions['settings'];
  readonly #logger: Logger;
  readonly #events: TaskPool;
  readonly #refreshes: TaskPool;
  readonly #refresher: Refresher;
  readonly #inFlight;

  constructor(options: WebhookHandlerOptions) {
    const { settings, parallelism = 50, refreshWorkers = 20, metrics = new MetricsRegistry() } = options;
    const logger = (options.logger ?? silentLogger).with({ component: 'api-server-webhook' });
    this.#settings = settings;
    this.#logger = logger;
    this.#events = new TaskPool({ parallelism, maxWaiting: QUEUE_SIZE, logger });
    this.#refreshes = new TaskPool({ parallelism: refreshWorkers, logger });
    this.#refresher = new Refresher({ ...options, metrics, logger }, this.#refreshes);
    this.#inFlight = metrics.gauge({
      name: 'argocd_webhook_handlers_in_flight',
      help: 'Number of webhook HandleEvent calls currently in progress.',
      labels: [],
    });
    this.#inFlight.set([], 0);
  }

  /** Answers a request. */
  readonly handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { headers, url = '' } = request;
    const sender = webhookSenderOf({ headers, url }, this.#settings.getSettings().webhookSecrets);
    if (!sender) {
      this.#logger.debug('Ignoring unknown webhook event');
      respondText(response, 400, 'Unknown webhook event');
      return;
    }
    const maxBytes = this.#settings.getMaxWebhookPayloadSize();
    let event: WebhookEvent;
    try {
      event = sender.parse(await this.#read(request, response, maxBytes));
    } catch (error) {
      const message = errorMessage(error);
      const isRefused = isArgoError(error, 'UNAUTHENTICATED');
      this.#logger.info(`${sender.name} webhook failed: ${message}`, isRefused ? SECURITY : {});
      if (isRefused && sender.isRegistry) respondText(response, 401, 'Unauthorized');
      else if (message === PAYLOAD_ERROR) {
        const limit = Math.floor(maxBytes / MEBIBYTE);
        const reason = `payload must be valid JSON under ${limit} MB`;
        respondText(response, 400, `Webhook processing failed: ${reason}`);
      } else respondText(response, request.method === 'POST' ? 400 : 405, 'Webhook processing failed');
      return;
    }
    if (!this.#accept(event)) {
      this.#logger.info('Queue is full, discarding webhook payload');
      respondText(response, 503, 'Queue is full, discarding webhook payload');
      return;
    }
    response.statusCode = 200;
    response.end();
  };

  /** A request that is too large counts as one without a body, so that its sender is still checked first. */
  async #read(request: IncomingMessage, response: ServerResponse, maxBytes: number): Promise<WebhookRequest> {
    try {
      return await readWebhookRequest(request, maxBytes);
    } catch {
      response.setHeader('connection', 'close');
      const { method = '', url = '', headers } = request;
      return { method, url, headers, body: Buffer.alloc(0) };
    }
  }

  /** Returns false when too many events are waiting already. */
  #accept(event: WebhookEvent): boolean {
    if (event.type !== 'push' && event.type !== 'registry') {
      this.#logger.info('Ignoring webhook event');
      return true;
    }
    return this.#events.add(async (signal) => {
      this.#inFlight.add([], 1);
      try {
        if (event.type === 'push') await this.#refresher.handlePush(event, signal);
        else await this.#refresher.handleRegistryEvent(event, signal);
      } finally {
        this.#inFlight.add([], -1);
      }
    });
  }

  /** Works on what is still waiting and then returns; when the signal is aborted, it gives up on the rest. */
  async close(signal?: AbortSignal): Promise<void> {
    await this.#events.close(signal);
    await this.#refreshes.close(signal);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
