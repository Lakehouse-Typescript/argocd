/** The clones of the repo server: where they are, who may use them, and what is checked out. */

import { chmod, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Repository } from '../api/types.ts';
import { mapConcurrent } from '../async.ts';
import type { Environment } from '../env.ts';
import { fileErrorText, isMissing } from '../files.ts';
import { GitClient } from '../git/client.ts';
import { type CredentialContext, gitCredentials, isInsecure, proxyOf } from '../git/creds.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { KeyedMutex, type Semaphore } from '../locks.ts';
import type { Logger } from '../log.ts';
import { causeText, StatusError } from '../settings/status-error.ts';
import { findEscapingLink, TempPaths } from './files.ts';
import type { RepoMetrics } from './metrics.ts';
import { PACKAGES_PREFIX } from './packages.ts';
import type { RepoCache } from './repo-cache.ts';
import { type Release, RepositoryLock } from './repository-lock.ts';

/** Options of {@link GitRepositories}. */
export interface GitRepositoriesOptions {
  /** Directory for the clones. */
  root: string;
  cache: RepoCache;
  credentials: CredentialContext;
  /** Keyring for signature checks. */
  gpgHome: string;
  /** Checks out submodules unless a request says something else. */
  submodules: boolean;
  /** Overrides Git settings that would disturb Argo CD. */
  builtInConfig: boolean;
  /** Limits how many servers are asked for their references at the same time. */
  listLimit: Semaphore;
  env: Environment;
  logger: Logger;
  metrics: RepoMetrics;
}

/** How to look up a revision. */
export interface ResolveOptions {
  /** Uses the list of references of the last minutes. */
  useCache?: boolean | undefined;
  tagPrefix?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** What to check out. */
export interface CheckOutOptions {
  submodules?: boolean | undefined;
  /** Number of commits to fetch; 0 for all. */
  depth?: number | undefined;
  /** False when the operation changes files, so that nobody else may use the clone meanwhile. */
  allowConcurrent?: boolean;
  signal?: AbortSignal | undefined;
}

/** Results are only kept for this many revisions. */
const MAX_LINK_CHECKS = 10_000;

/** The search for a link that leaves a clone. */
interface LinkCheck {
  readonly result: Promise<string | undefined>;
  isRunning: boolean;
}

/** All clones of a repo server. */
export class GitRepositories {
  /** The directories of the clones by normalized URL. */
  readonly paths: TempPaths;
  readonly #options: GitRepositoriesOptions;
  readonly #locks = new RepositoryLock();
  readonly #fetches = new KeyedMutex();
  readonly #linkChecks = new Map<string, LinkCheck>();

  constructor(options: GitRepositoriesOptions) {
    this.#options = options;
    this.paths = new TempPaths(options.root);
  }

  /** Finds the clones that an earlier process left, and deletes its downloaded packages. */
  async restore(): Promise<void> {
    const { root, logger } = this.#options;
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
      await chmod(root, 0o700);
      const entries = await readdir(root, { withFileTypes: true });
      const directories = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(root, entry.name));
      const isPackages = (path: string): boolean => basename(path).startsWith(PACKAGES_PREFIX);
      for (const path of directories.filter(isPackages)) await rm(path, { recursive: true, force: true });
      await mapConcurrent(
        directories.filter((path) => !isPackages(path)),
        8,
        async (path) => {
          const hide = await this.#show(path);
          const url = await remoteUrl(path);
          if (url !== undefined) this.paths.add(normalizeGitUrl(url), path);
          await hide();
        },
      );
      // Nobody needs to list the clones, whose names are random.
      await chmod(root, 0o300);
    } catch (error) {
      logger.warn(`Failed to restore cloned repositories paths: ${fileErrorText(error)}`);
    }
  }

  /** Deletes all clones. */
  async deleteAll(): Promise<void> {
    const { root } = this.#options;
    await chmod(root, 0o700);
    for (const name of await readdir(root)) {
      // Unused clones have no permissions, so that they could not be deleted.
      await chmod(join(root, name), 0o700);
    }
    await rm(root, { recursive: true, force: true });
  }

  /** A client for the clone of a repository, which may not exist yet. */
  client(repo: Repository, options: Omit<ResolveOptions, 'signal'> = {}): GitClient {
    const { cache, credentials, gpgHome, builtInConfig, listLimit, env, logger, metrics } = this.#options;
    const repoUrl = repo.repo ?? '';
    return new GitClient({
      repoUrl,
      root: this.paths.get(normalizeGitUrl(repoUrl)),
      credentials: gitCredentials(repo, credentials),
      insecure: isInsecure(repo),
      enableLfs: repo.enableLfs === true,
      proxy: proxyOf(repo),
      trust: credentials.trust,
      gpgHome,
      referenceCache: cache,
      useCachedReferences: options.useCache === true,
      ...(options.tagPrefix ? { tagPrefix: options.tagPrefix } : {}),
      builtInConfig,
      listLimit,
      observe: (operation, url) => metrics.gitRequest(operation, url),
      env,
      logger,
    });
  }

  /** Finds the commit that a branch, tag or version range stands for. */
  async resolve(
    repo: Repository,
    revision: string,
    options: ResolveOptions = {},
  ): Promise<{ client: GitClient; commit: string }> {
    const client = this.client(repo, options);
    return { client, commit: await this.resolveWith(client, revision, options.signal) };
  }

  /** Like {@link resolve} with a client that is there already. */
  resolveWith(client: GitClient, revision: string, signal?: AbortSignal): Promise<string> {
    return this.#counted('ls-remote', client, revision, client.resolveRevision(revision, signal));
  }

  async #counted<T>(
    operation: 'fetch' | 'ls-remote',
    client: GitClient,
    revision: string,
    work: Promise<T>,
  ): Promise<T> {
    try {
      return await work;
    } catch (error) {
      this.#options.metrics.gitFailure(operation, client.repoUrl, revision);
      throw error;
    }
  }

  /** Checks out a commit, after waiting for operations that use another one. Call the result to give it back. */
  async checkOut(client: GitClient, commit: string, options: CheckOutOptions = {}): Promise<Release> {
    const { depth = 0, submodules = this.#options.submodules, allowConcurrent = true, signal } = options;
    const prepare = async (clean: boolean): Promise<Release> => {
      const hide = await this.#show(client.root);
      try {
        const work = this.#checkOut(client, commit, depth, { submodules, clean });
        await this.#counted('fetch', client, commit, work);
      } catch (error) {
        await hide();
        throw error;
      }
      return hide;
    };
    // Without submodules it is not the same for others.
    const state = submodules ? commit : `${commit} without submodules`;
    return this.#locks.acquire(client.root, state, allowConcurrent, prepare, signal);
  }

  async #checkOut(
    client: GitClient,
    revision: string,
    depth: number,
    options: { submodules: boolean; clean: boolean },
  ): Promise<void> {
    await failing('Failed to initialize git repo', client.init());
    const skipFetch = await client.hasRevision(revision);
    this.#options.logger.debug(`Checking out revision ${revision}`, { skipFetch });
    if (!skipFetch) {
      // Fetching everything at once keeps the clone small; every fetch of a single commit adds a pack.
      await failing('Failed to fetch default', client.fetch(depth > 0 ? revision : '', depth));
    }
    try {
      await client.checkout(revision, options);
    } catch (error) {
      this.#logFallback('checkout', revision, error);
      await failing(`Failed to checkout revision ${revision}`, client.fetch(revision, depth));
      await failing('Failed to checkout FETCH_HEAD', client.checkout('FETCH_HEAD', options));
    }
  }

  #logFallback(step: string, revision: string, error: unknown): void {
    const { logger } = this.#options;
    logger.info(`Failed to ${step} revision ${revision}: ${causeText(error)}`);
    logger.info(
      `Fallback to fetching specific revision ${revision}. ref might not have been in the default refspec fetched.`,
    );
  }

  /** Fetches a commit into a clone that is checked out, unless it is there already. */
  async fetchCommit(client: GitClient, commit: string, depth = 0, signal?: AbortSignal): Promise<void> {
    if (await client.hasRevision(commit, signal)) return;
    // Others may use the same clone, and two shallow fetches at the same time fail.
    const fetchMissing = async (): Promise<void> => {
      if (await client.hasRevision(commit, signal)) return;
      if (depth === 0) {
        await client.fetch();
        if (await client.hasRevision(commit, signal)) return;
        this.#logFallback('fetch', commit, 'not in the default refspec');
      }
      await failing(`Failed to fetch revision ${commit}`, client.fetch(commit, depth));
    };
    const work = this.#fetches.run(client.root, fetchMissing, signal);
    await this.#counted('fetch', client, commit, work);
  }

  /**
   * Like {@link findEscapingLink} for a commit that is checked out. Remembers the result. Without the cache, it is only
   * shared with those that ask at the same time, since the files stay as they are until all of them are done.
   */
  async escapingLink(client: GitClient, commit: string, noCache: boolean): Promise<string | undefined> {
    const key = `${client.root}/${commit}`;
    const known = this.#linkChecks.get(key);
    if (known && (!noCache || known.isRunning)) return known.result;
    const check: LinkCheck = { result: findEscapingLink(client.root, ['.git']), isRunning: true };
    this.#linkChecks.set(key, check);
    for (const oldest of this.#linkChecks.keys()) {
      if (this.#linkChecks.size <= MAX_LINK_CHECKS) break;
      this.#linkChecks.delete(oldest);
    }
    try {
      return await check.result;
    } catch (error) {
      if (this.#linkChecks.get(key) === check) this.#linkChecks.delete(key);
      throw error;
    } finally {
      check.isRunning = false;
    }
  }

  /** Gives this process access to a clone. The result takes it away again, so that other clones cannot be read. */
  async #show(path: string): Promise<Release> {
    const { logger } = this.#options;
    const change = async (mode: number, what: string): Promise<void> => {
      try {
        await chmod(path, mode);
      } catch (error) {
        if (mode === 0 || !isMissing(error)) {
          logger.warn(`Failed to ${what} permissions on ${path}: ${fileErrorText(error)}`);
        }
      }
    };
    await change(0o700, 'restore read/write/execute');
    return () => change(0, 'remove');
  }
}

async function failing<T>(step: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new StatusError('Internal', `${step}: ${causeText(error)}`, { cause: error });
  }
}

/** The URL of a clone as its settings have it; `undefined` when the directory is not a clone. */
async function remoteUrl(path: string): Promise<string | undefined> {
  const config = await readFile(join(path, '.git', 'config'), 'utf8').catch(() => '');
  const [, url] = /^\[remote "origin"\]\n(?:[ \t].*\n)*?[ \t]+url = ([^"\\\n]+)$/m.exec(config) ?? [];
  return url;
}
