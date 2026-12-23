/** Cached manifests, and a pause after failures: an application that cannot be rendered must not keep the server busy. */
import { ArgoError } from '../errors.ts';
import type { Logger } from '../log.ts';
import { causeText } from '../settings/status-error.ts';
import type { CachedManifests, RepoCache } from './repo-cache.ts';
import type { ManifestResponse } from './types.ts';

/** When to stop trying, and when to try again. */
export interface PauseSettings {
  /** Number of failures in a row after which the error is answered from the cache; 0 tries every time. */
  afterFailures: number;
  /** Tries again after this many minutes; 0 for never. */
  minutes: number;
  /** Tries again after this many answers from the cache; 0 for never. */
  requests: number;
}

/** Reads and writes the results of manifest generation. */
export class ManifestCache {
  readonly #cache: RepoCache;
  readonly #pause: PauseSettings;
  readonly #logger: Logger;
  readonly #now: () => number;

  /** @param now The time in milliseconds. */
  constructor(cache: RepoCache, pause: PauseSettings, logger: Logger, now: () => number = Date.now) {
    this.#cache = cache;
    this.#pause = pause;
    this.#logger = logger;
    this.#now = now;
  }

  /**
   * Finds manifests. Returns `undefined` when they must be generated, and throws the last error while generation is
   * paused.
   *
   * @param isFirst False when the same request asks again, which does not count as another answer.
   */
  async find(key: string, revision: string, isFirst: boolean): Promise<ManifestResponse | undefined> {
    let entry: CachedManifests | undefined;
    try {
      entry = await this.#cache.getManifests(key, revision);
    } catch (error) {
      this.#logger.warn('manifest cache error', { cacheKey: key, error });
      return undefined;
    }
    if (!entry) return undefined;
    if (this.#pause.afterFailures === 0 || entry.firstFailureTimestamp === 0) return entry.manifestResponse;
    if (entry.numberOfConsecutiveFailures < this.#pause.afterFailures) return undefined;
    if (this.#isPauseOver(entry)) {
      this.#logger.info('manifest error cache hit and reset', { cacheKey: key });
      await this.#attempt(key, () => this.#cache.deleteManifests(key));
      return undefined;
    }
    this.#logger.info('manifest error cache hit', { cacheKey: key });
    if (isFirst) {
      const numberOfCachedResponsesReturned = entry.numberOfCachedResponsesReturned + 1;
      await this.#attempt(key, () =>
        this.#cache.setManifests(key, { ...entry, numberOfCachedResponsesReturned }),
      );
    }
    throw new ArgoError(
      'MANIFEST_GENERATION_FAILED',
      `Manifest generation error (cached): ${entry.mostRecentError}`,
    );
  }

  #isPauseOver(entry: CachedManifests): boolean {
    const { minutes, requests } = this.#pause;
    const elapsed = Math.trunc((this.#seconds() - entry.firstFailureTimestamp) / 60);
    return (
      (minutes > 0 && elapsed >= minutes) ||
      (requests > 0 && entry.numberOfCachedResponsesReturned >= requests)
    );
  }

  /** Stores generated manifests and forgets earlier failures. */
  async store(key: string, manifestResponse: ManifestResponse): Promise<void> {
    await this.#attempt(key, () =>
      this.#cache.setManifests(key, {
        manifestResponse,
        mostRecentError: '',
        firstFailureTimestamp: 0,
        numberOfConsecutiveFailures: 0,
        numberOfCachedResponsesReturned: 0,
      }),
    );
  }

  /** Counts a failure. Throws when that is not possible, because generation could then never pause. */
  async recordFailure(key: string, revision: string, error: unknown): Promise<void> {
    if (this.#pause.afterFailures === 0) return;
    const entry = await this.#cache.getManifests(key, revision);
    await this.#cache.setManifests(key, {
      ...entry,
      mostRecentError: causeText(error),
      firstFailureTimestamp: entry?.firstFailureTimestamp || this.#seconds(),
      numberOfConsecutiveFailures: (entry?.numberOfConsecutiveFailures ?? 0) + 1,
      numberOfCachedResponsesReturned: entry?.numberOfCachedResponsesReturned ?? 0,
    });
  }

  #seconds(): number {
    return Math.trunc(this.#now() / 1000);
  }

  async #attempt(key: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.#logger.warn('manifest cache set error', { cacheKey: key, error });
    }
  }
}
