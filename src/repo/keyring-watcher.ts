/** Keeps a GnuPG keyring in step with the directory where the keys of `argocd-gpg-keys-cm` are mounted. */
import { type FSWatcher, watch } from 'node:fs';
import { errorMessage } from '../errors.ts';
import type { GpgKeyring } from '../git/gpg.ts';
import type { Logger } from '../log.ts';

/** Several files change at once when a mounted ConfigMap is updated. */
const SETTLE_MS = 200;
/** Time until the next try when the directory cannot be watched. */
const RETRY_MS = 1000;

/** Imports and deletes keys whenever the directory changes, until it is closed. */
export class KeyringWatcher {
  readonly #keyring: GpgKeyring;
  readonly #directory: string;
  readonly #logger: Logger;
  #watcher: FSWatcher | undefined;
  #timer: NodeJS.Timeout | undefined;
  #update: Promise<void> = Promise.resolve();
  #isClosed = false;

  private constructor(keyring: GpgKeyring, directory: string, logger: Logger) {
    this.#keyring = keyring;
    this.#directory = directory;
    this.#logger = logger;
  }

  /** Creates the keyring, imports the keys and starts to watch. Throws when the keys are not valid. */
  static async start(keyring: GpgKeyring, directory: string, logger: Logger): Promise<KeyringWatcher> {
    logger.info(`Initializing GnuPG keyring at ${keyring.home}`);
    await keyring.initialize();
    const watcher = new KeyringWatcher(keyring, directory, logger);
    watcher.#watch();
    try {
      await watcher.#synchronize();
    } catch (error) {
      await watcher.close();
      throw error;
    }
    return watcher;
  }

  /** Watches the directory, also when it was replaced by another one. Returns false when it is missing. */
  #watch(): boolean {
    this.#watcher?.close();
    this.#watcher = undefined;
    const retry = (error: unknown): void => {
      this.#logger.error(`Error watching ${this.#directory}: ${errorMessage(error)}`);
      this.#schedule(RETRY_MS);
    };
    try {
      this.#watcher = watch(this.#directory, { persistent: false }, () => this.#schedule(SETTLE_MS));
      this.#watcher.on('error', retry);
      return true;
    } catch (error) {
      retry(error);
      return false;
    }
  }

  #schedule(delayMs: number): void {
    if (this.#isClosed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (!this.#watch()) return;
      this.#update = this.#update
        .then(() => this.#synchronize())
        .catch((error: unknown) => {
          this.#logger.error(`Could not sync keyring: ${errorMessage(error)}`);
        });
    }, delayMs).unref();
  }

  async #synchronize(): Promise<void> {
    if (this.#isClosed) return;
    const { added, removed } = await this.#keyring.syncFrom(this.#directory);
    this.#logger.info(`Loaded ${added.length} (and removed ${removed.length}) keys from keyring`);
  }

  /** Stops watching, and stops the processes of the keyring. */
  async close(): Promise<void> {
    this.#isClosed = true;
    clearTimeout(this.#timer);
    this.#watcher?.close();
    await this.#update;
    await this.#keyring.close();
  }
}
