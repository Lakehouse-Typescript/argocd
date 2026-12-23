/** Single sign-on as it is configured at the moment. */
import { createDexProxy, type DexConnection, type SharedCache, SsoClient } from '../auth/index.ts';
import { errorMessage } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import type { Logger } from '../log.ts';
import { forbidCaching, type HttpHandler, respondText } from '../rpc/index.ts';
import type { ServerSettings, SettingsManager } from '../settings/index.ts';

/** What single sign-on needs. */
export interface SingleSignOnOptions {
  readonly settings: Pick<SettingsManager, 'getSettings' | 'subscribe'>;
  readonly baseHref: string;
  readonly cache: SharedCache;
  /** Where the bundled Dex is. */
  readonly dex?: DexConnection;
  readonly env?: Environment;
  readonly logger: Logger;
}

/** Everything that the client depends on. Other changes must not make it forget the keys of the provider. */
const relevantParts = (settings: ServerSettings): string =>
  JSON.stringify([
    settings.url,
    settings.additionalUrls,
    settings.dexConfig,
    settings.dexAuthConnectorId,
    settings.oidcConfigRaw,
    settings.oidcTlsInsecureSkipVerify,
    [...settings.secrets],
    settings.serverSignature.toString('base64'),
  ]);

/** Keeps the client for the provider, and makes a new one when the settings change. */
export class SingleSignOn implements Disposable {
  readonly #options: SingleSignOnOptions;
  readonly #stop: () => void;
  readonly #dexProxy: HttpHandler | undefined;
  #parts = '';
  #client: SsoClient | undefined;

  constructor(options: SingleSignOnOptions) {
    const { settings, dex, baseHref, logger } = options;
    this.#options = options;
    this.#dexProxy = dex && createDexProxy(dex, baseHref, logger);
    this.#use(settings.getSettings());
    this.#stop = settings.subscribe((changed) => {
      try {
        this.#use(changed);
      } catch (error) {
        logger.error(`Failed to apply the settings for single sign-on: ${errorMessage(error)}`);
      }
    });
  }

  /** The client as long as a provider is configured. */
  readonly getClient = (): SsoClient | undefined => this.#client;

  /** The handlers of the paths for logins. Without a provider they do the same as `fallback`. */
  handlers(fallback: HttpHandler): Record<string, HttpHandler> {
    return {
      '/auth/login': (request, response) =>
        this.#client ? this.#client.handleLogin(request, response) : fallback(request, response),
      '/auth/callback': (request, response) =>
        this.#client ? this.#client.handleCallback(request, response) : fallback(request, response),
      '/api/dex/': (request, response) => {
        if (this.#client && this.#dexProxy) return this.#dexProxy(request, response);
        forbidCaching(response);
        return respondText(response, 404, 'Not Found');
      },
    };
  }

  [Symbol.dispose](): void {
    this.#stop();
  }

  #use(settings: ServerSettings): void {
    const parts = settings.isSsoConfigured ? relevantParts(settings) : '';
    if (parts === this.#parts) return;
    this.#client = parts === '' ? undefined : new SsoClient({ ...this.#options, settings });
    this.#parts = parts;
  }
}
