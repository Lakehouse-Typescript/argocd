/** What the repo server keeps in its {@link Cache}, and under which keys. */
import { createHash } from 'node:crypto';
import type { ApplicationSource, RefTarget, SourceIntegrity } from '../api/types.ts';
import { isChartSource } from '../application/index.ts';
import type { GitReference, ReferenceCache } from '../git/refs.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { Cache } from './cache.ts';
import type { ManifestResponse } from './types.ts';

/** Commits of referenced repositories by normalized URL. */
export type ResolvedRevisions = ReadonlyMap<string, string>;

/** The outcome of generating manifests: a response, or what is known about failures. */
export interface CachedManifests {
  manifestResponse?: ManifestResponse | undefined;
  mostRecentError: string;
  /** Unix time of the first of several failures in a row; 0 when there was none. */
  firstFailureTimestamp: number;
  numberOfConsecutiveFailures: number;
  /** How often the error was answered from the cache. */
  numberOfCachedResponsesReturned: number;
}

/** The parts of a request that manifests depend on. */
export interface ManifestKeySource {
  applicationSource: ApplicationSource;
  refSources?: Record<string, RefTarget>;
  kubeVersion?: string;
  apiVersions?: string[];
  namespace?: string;
  trackingMethod?: string;
  appLabelKey?: string;
  appName?: string;
  installationID?: string;
  sourceIntegrity?: SourceIntegrity;
}

/** How long entries live. */
export interface RepoCacheOptions {
  /** Lifetime of results for a fixed revision. 24 hours by default. */
  repoExpirationMs?: number;
  /** Lifetime of what a branch, tag or version range resolves to. 3 minutes by default. */
  revisionExpirationMs?: number;
  /** How long one caller may keep others waiting while it lists references. 10 seconds by default. */
  lockTimeoutMs?: number;
  logger?: Logger;
}

const DEFAULT_EXPIRATION_MS = 24 * 60 * 60_000;

const LOCKED = 'locked';

const hash = (value: unknown): string =>
  createHash('sha256').update(stringifyJson(value)).digest('base64url');

/** Everything about a source that can change the result, apart from the revision. */
function sourceHash(
  source: ApplicationSource,
  refSources: Record<string, RefTarget> | undefined,
  refRevisions: ResolvedRevisions | undefined,
): string {
  // The commit stands for these two, except for charts.
  const { repoURL, targetRevision, ...rest } = source;
  const refs = Object.entries(refSources ?? {}).map(([name, { Repo, Chart }]) => [
    name,
    Repo.repo ?? '',
    Repo.project ?? '',
    refRevisions?.get(normalizeGitUrl(Repo.repo ?? '')) ?? '',
    Chart,
  ]);
  return hash([
    isChartSource(source) ? source : rest,
    refs.sort(([a = ''], [b = '']) => (a < b ? -1 : 1)),
    [...(refRevisions ?? [])].sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
}

/** The key of generated manifests. */
export function manifestKey(
  request: ManifestKeySource,
  revision: string,
  refRevisions: ResolvedRevisions,
): string {
  const { trackingMethod = '', appLabelKey = '', apiVersions = [], kubeVersion = '' } = request;
  const isLabel = trackingMethod === '' || trackingMethod === 'label';
  const source = sourceHash(request.applicationSource, request.refSources, refRevisions);
  return [
    'mfst',
    isLabel ? appLabelKey : `${trackingMethod}:${appLabelKey}`,
    request.appName ?? '',
    revision,
    request.namespace ?? '',
    hash([source, kubeVersion, [...apiVersions].sort()]),
    request.sourceIntegrity ? hash(request.sourceIntegrity) : '',
    request.installationID ?? '',
  ].join('|');
}

/** The typed cache of the repo server. A value that cannot be read counts as missing; a failing store throws. */
export class RepoCache implements ReferenceCache {
  readonly lockTimeoutMs: number;
  readonly #cache: Cache;
  readonly #repoExpirationMs: number;
  readonly #revisionExpirationMs: number;
  readonly #logger: Logger;

  constructor(cache: Cache, options: RepoCacheOptions = {}) {
    this.#cache = cache;
    this.#repoExpirationMs = options.repoExpirationMs || DEFAULT_EXPIRATION_MS;
    // With a reconciliation timeout of 0, which turns polling off, the original also uses its default here.
    this.#revisionExpirationMs = (options.revisionExpirationMs ?? 3 * 60_000) || DEFAULT_EXPIRATION_MS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.#logger = options.logger ?? silentLogger;
  }

  // Results for a fixed revision. A failure of the store only costs time, so it is logged and nothing more.

  /** Reads a result that was stored with {@link remember}. */
  async recall<T>(key: string): Promise<T | undefined> {
    try {
      const value = await this.#read<T>(key);
      this.#logger.debug(value === undefined ? 'cache miss' : 'cache hit', { cacheKey: key });
      return value;
    } catch (error) {
      this.#logger.warn('cache get error', { cacheKey: key, error });
      return undefined;
    }
  }

  /** Stores a result for a fixed revision. */
  async remember(key: string, value: unknown): Promise<void> {
    await this.#remember(key, value, this.#repoExpirationMs);
  }

  /** Stores what may soon be outdated, such as the index of a repository. */
  async rememberBriefly(key: string, value: unknown): Promise<void> {
    await this.#remember(key, value, this.#revisionExpirationMs);
  }

  async #remember(key: string, value: unknown, ttlMs: number): Promise<void> {
    try {
      await this.#cache.set(key, JSON.stringify(value), ttlMs);
    } catch (error) {
      this.#logger.warn('cache set error', { cacheKey: key, error });
    }
  }

  async #read<T>(key: string): Promise<T | undefined> {
    const text = await this.#cache.get(key);
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      this.#logger.warn('cache entry is damaged', { cacheKey: key });
      return undefined;
    }
  }

  // Files and lists of the ApplicationSet generators

  /** Reads files that were stored with {@link rememberFiles}. */
  async recallFiles(key: string): Promise<Record<string, Uint8Array> | undefined> {
    const files = await this.recall<Record<string, string>>(key);
    return files && mapValues(files, (content) => new Uint8Array(Buffer.from(content, 'base64')));
  }

  /** Stores the contents of files by path. */
  async rememberFiles(key: string, files: Record<string, Uint8Array>): Promise<void> {
    await this.remember(
      key,
      mapValues(files, (content) => Buffer.from(content).toString('base64')),
    );
  }

  // Manifests

  /** The manifests or the failures stored for a key. */
  async getManifests(key: string, revision: string): Promise<CachedManifests | undefined> {
    const stored = await this.#read<{ hash?: string; entry?: CachedManifests }>(key);
    if (!stored) return undefined;
    const { hash: expected, entry } = stored;
    if (!entry || hash(entry) !== expected || (!entry.manifestResponse && entry.mostRecentError === '')) {
      this.#logger.warn('Manifest hash did not match expected value or cached manifests response is empty', {
        cacheKey: key,
      });
      await this.#cache.delete(key);
      return undefined;
    }
    // Manifests move to newer revisions without being generated again.
    return entry.manifestResponse
      ? { ...entry, manifestResponse: { ...entry.manifestResponse, revision } }
      : entry;
  }

  /** Stores manifests or failures. */
  async setManifests(key: string, entry: CachedManifests): Promise<void> {
    await this.#cache.set(key, JSON.stringify({ hash: hash(entry), entry }), this.#repoExpirationMs);
  }

  /** Removes manifests or failures. */
  async deleteManifests(key: string): Promise<void> {
    await this.#cache.delete(key);
  }

  /** Moves manifests to the key of another revision. Returns false when there are none. */
  async moveManifests(from: string, to: string): Promise<boolean> {
    return this.#cache.rename(from, to, this.#repoExpirationMs);
  }

  // References of Git repositories

  async get(repoUrl: string): Promise<{ references?: GitReference[]; lockId?: string }> {
    const entries = await this.#read<[string, string][]>(referencesKey(repoUrl));
    const [first] = entries ?? [];
    if (!entries || !first) return {};
    if (first[0] === LOCKED) return { lockId: first[1] };
    return { references: entries.map(([name, value]) => toReference(name, value)) };
  }

  async lock(repoUrl: string, lockId: string): Promise<void> {
    const value = JSON.stringify([[LOCKED, lockId]]);
    try {
      await this.#cache.setIfAbsent(referencesKey(repoUrl), value, this.lockTimeoutMs);
    } catch (error) {
      this.#logger.error('Error attempting to acquire git references cache lock', { error });
    }
  }

  async set(repoUrl: string, references: GitReference[]): Promise<void> {
    const value = references.map((ref) => [ref.name, 'hash' in ref ? ref.hash : `ref: ${ref.target}`]);
    await this.#cache.set(referencesKey(repoUrl), JSON.stringify(value), this.#revisionExpirationMs);
  }

  async unlock(repoUrl: string, lockId: string): Promise<void> {
    if ((await this.get(repoUrl)).lockId === lockId) await this.#cache.delete(referencesKey(repoUrl));
  }
}

const referencesKey = (repoUrl: string): string => `git-refs|${repoUrl}`;

const toReference = (name: string, value: string): GitReference =>
  value.startsWith('ref: ') ? { name, target: value.slice('ref: '.length) } : { name, hash: value };

const mapValues = <A, B>(record: Record<string, A>, convert: (value: A) => B): Record<string, B> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, convert(value)]));

/** Keys of results for a fixed revision. */
export const cacheKeys = {
  apps: (repo: string, revision: string): string => `ldir|${repo}|${revision}`,
  /** `context` is what else the details depend on, such as the name of the application. */
  appDetails: (
    source: ApplicationSource,
    refSources: Record<string, RefTarget> | undefined,
    revision: string,
    refRevisions: ResolvedRevisions,
    context: unknown,
  ): string => `appdetails|${revision}|${hash([sourceHash(source, refSources, refRevisions), context])}`,
  revisionMetadata: (repo: string, revision: string): string => `revisionmetadata|${repo}|${revision}`,
  chartDetails: (repo: string, chart: string, version: string): string =>
    `chartdetails|${repo}|${chart}|${version}`,
  ociMetadata: (repo: string, revision: string): string => `ocimetadata|${repo}|${revision}`,
  /** `context` is what else the result depends on, such as the pattern and required signatures. */
  gitFiles: (repo: string, revision: string, context: unknown): string =>
    `gitfiles|${repo}|${revision}|${hash(context)}`,
  gitDirectories: (repo: string, revision: string, context: unknown): string =>
    `gitdirs|${repo}|${revision}|${hash(context)}`,
  gitChanges: (repo: string, revision: string, syncedRevision: string): string =>
    `gitFilesChanges|${repo}|${revision}|${syncedRevision}`,
  ociFiles: (repo: string, revision: string, pattern: string): string =>
    `ocifiles|${repo}|${revision}|${pattern}`,
  ociDirectories: (repo: string, revision: string): string => `ocidirs|${repo}|${revision}`,
  helmIndex: (repo: string): string => `helm-charts|${repo}`,
  ociTags: (repo: string): string => `oci-tag-list|${repo}`,
} as const;
