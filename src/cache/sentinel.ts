/** Finds the master of a replicated Redis with the help of its Sentinels. */
import { ArgoError, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import {
  type ConnectionSettings,
  type Endpoint,
  formatEndpoint,
  parseEndpoint,
  RedisConnection,
} from './connection.ts';
import type { Reply } from './resp.ts';
import { Subscriber } from './subscriber.ts';

/** Sentinels tell each other's addresses. More than this many cannot be right. */
const MAX_SENTINELS = 100;
const SWITCH_CHANNEL = '+switch-master';

/** Options of {@link SentinelLocator}. */
export interface SentinelLocatorOptions {
  readonly endpoints: readonly Endpoint[];
  readonly masterName: string;
  /** How to talk to the Sentinels. */
  readonly settings: ConnectionSettings;
  /** Called whenever the master may have changed; see {@link SentinelLocator.isMaster}. */
  readonly onMaster: () => void;
  readonly logger: Logger;
}

/** Asks the Sentinels for the master, and follows them when they choose another one. */
export class SentinelLocator {
  readonly #options: SentinelLocatorOptions;
  /** By their text. The one that answered last comes first. */
  #sentinels: Map<string, Endpoint>;
  readonly #closed = new AbortController();
  readonly #subscriber: Subscriber;
  #watching: Promise<void> | undefined;
  /** The address of the master that was heard of last. */
  #master = '';

  constructor(options: SentinelLocatorOptions) {
    this.#options = options;
    this.#sentinels = new Map(options.endpoints.map((endpoint) => [formatEndpoint(endpoint), endpoint]));
    this.#subscriber = new Subscriber({ open: (signal) => this.#openAny(signal), logger: options.logger });
  }

  /** The address of the master. Asks all Sentinels at once, since some may be down, and takes the first answer. */
  async locate(): Promise<Endpoint> {
    this.#watching ??= this.#watch();
    const done = new AbortController();
    const stop = (): void => done.abort();
    this.#closed.signal.addEventListener('abort', stop);
    try {
      const sentinels = [...this.#sentinels.values()];
      const master = await Promise.any(sentinels.map((sentinel) => this.#ask(sentinel, done.signal)));
      this.#master = formatEndpoint(master);
      return master;
    } catch (error) {
      throw unreachable(error instanceof AggregateError ? error.errors : [error]);
    } finally {
      this.#closed.signal.removeEventListener('abort', stop);
      stop();
    }
  }

  /** Tells whether nobody has named another master since {@link locate} has returned this one. */
  isMaster(endpoint: Endpoint): boolean {
    return formatEndpoint(endpoint) === this.#master;
  }

  /** Asks one Sentinel, until the signal aborts. */
  async #ask(sentinel: Endpoint, signal: AbortSignal): Promise<Endpoint> {
    const { masterName, settings } = this.#options;
    const connection = await RedisConnection.open(sentinel, settings, signal);
    const [address, others] = await Promise.all([
      connection.send(['SENTINEL', 'get-master-addr-by-name', masterName]),
      connection.send(['SENTINEL', 'sentinels', masterName]).catch(() => []),
    ]);
    const [host, port] = texts(address);
    if (host === undefined || port === undefined) {
      const name = formatEndpoint(sentinel);
      throw new ArgoError('UNAVAILABLE', `the sentinel at ${name} does not know '${masterName}'`);
    }
    this.#remember(sentinel, others);
    return parseEndpoint(joinAddress(host, port));
  }

  #remember(answered: Endpoint, others: Reply): void {
    const known = new Map([[formatEndpoint(answered), answered], ...this.#sentinels]);
    for (const other of Array.isArray(others) ? others : []) {
      const fields = texts(other);
      const field = (name: string): string => {
        const index = fields.findIndex((text, at) => at % 2 === 0 && text === name);
        return index === -1 ? '' : (fields[index + 1] ?? '');
      };
      const address = joinAddress(field('ip'), field('port'));
      if (known.size >= MAX_SENTINELS || known.has(address)) continue;
      try {
        known.set(address, parseEndpoint(address));
      } catch {
        // A Sentinel that has no address yet.
      }
    }
    this.#sentinels = known;
  }

  /** Follows the messages about failovers until {@link close}. */
  async #watch(): Promise<void> {
    const { masterName, onMaster, logger } = this.#options;
    const onSwitch = (message: string): void => {
      const [name, , , host = '', port = ''] = message.split(' ');
      if (name !== masterName) return;
      const master = parseEndpoint(joinAddress(host, port));
      this.#master = formatEndpoint(master);
      logger.info(`The master of Redis is now at ${this.#master}`);
      onMaster();
    };
    // The master may have changed before the subscription took effect.
    const onSubscribed = (): void => {
      this.locate().then(onMaster, () => undefined);
    };
    while (!this.#closed.signal.aborted) {
      try {
        await this.#subscriber.subscribe(SWITCH_CHANNEL, onSwitch, this.#closed.signal, onSubscribed);
      } catch (error) {
        logger.warn(`Failed to understand a message of a Redis sentinel: ${errorMessage(error)}`);
      }
    }
  }

  async #openAny(signal: AbortSignal): Promise<RedisConnection> {
    const reasons: unknown[] = [];
    for (const sentinel of this.#sentinels.values()) {
      try {
        return await RedisConnection.open(sentinel, this.#options.settings, signal);
      } catch (error) {
        reasons.push(error);
      }
    }
    throw unreachable(reasons);
  }

  /** Stops following the Sentinels. */
  async close(): Promise<void> {
    this.#closed.abort();
    await this.#subscriber.close();
    await this.#watching;
  }
}

const joinAddress = (host: string, port: string): string =>
  host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;

const texts = (reply: Reply): string[] => (Array.isArray(reply) ? reply.map(String) : []);

const unreachable = (reasons: readonly unknown[]): ArgoError =>
  new ArgoError(
    'UNAVAILABLE',
    `all sentinels specified in configuration are unreachable: ${reasons.map(errorMessage).join('; ')}`,
  );
