/** Gets the files of an application source, from wherever they are, and runs an operation with them. */
import type {
  ApplicationSource,
  RefTarget,
  Repository,
  SourceIntegrity,
  SourceIntegrityCheckResult,
} from '../api/types.ts';
import { isChartSource, isOciSource } from '../application/index.ts';
import { ArgoError, withContext, wrapError } from '../errors.ts';
import type { GitClient } from '../git/client.ts';
import type { GpgKeyring } from '../git/gpg.ts';
import { verifyGitSource } from '../git/source-integrity.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { Semaphore } from '../locks.ts';
import type { Logger } from '../log.ts';
import { causeText } from '../settings/status-error.ts';
import { appDirectory, findEscapingLink } from './files.ts';
import type { GitRepositories } from './git-repositories.ts';
import { HelmRepository, type HelmRepositoryContext, isHelmOciRepo } from './helm-repository.ts';
import { referenceOf } from './helm-values.ts';
import type { RepoMetrics } from './metrics.ts';
import { OciClient, type OciClientContext } from './oci-client.ts';
import type { ResolvedRevisions } from './repo-cache.ts';

/** Which files an operation needs. */
export interface CheckoutRequest {
  repo: Repository;
  source: ApplicationSource;
  /** Branch, tag, version range or commit. */
  revision: string;
  /** Sources of the same application by `$name`; the ones that value files name are checked out too. */
  refSources?: Record<string, RefTarget> | undefined;
  /** The application has several sources. */
  hasMultipleSources: boolean;
  sourceIntegrity?: SourceIntegrity | undefined;
  /** Downloads charts and images again. */
  noCache: boolean;
  /** Resolves branches and tags again. */
  noRevisionCache: boolean;
  /** False when the operation changes files. */
  allowConcurrent: boolean;
  signal?: AbortSignal | undefined;
}

/** The files of a source. */
export interface Checkout {
  root: string;
  /** What the revision resolved to: a commit, a chart version or a digest. */
  revision: string;
  /** The commit that is checked out; the same as `revision` for charts and images. */
  commit: string;
  /** The commits of the other sources by normalized URL. */
  references: ResolvedRevisions;
  /** Finds the directory of the application after checking signatures and the other sources. */
  open(): Promise<OpenedSource>;
  /** Lets others use the repository. The files must not be read after that. */
  release(): Promise<void>;
}

/** The directory of an application. */
export interface OpenedSource {
  appPath: string;
  integrity?: SourceIntegrityCheckResult | undefined;
  /** What Git says about the signature, for old clients. */
  signature: string;
}

/** What a {@link SourceCheckout} works with. */
export interface CheckoutContext {
  git: GitRepositories;
  helm: HelmRepositoryContext;
  oci: OciClientContext;
  keyring: GpgKeyring;
  /** Limits how many operations have files at the same time. */
  slots: Semaphore;
  /** Accepts repositories with links to files outside of them. */
  allowEscapingLinks: boolean;
  metrics: RepoMetrics;
  logger: Logger;
}

/** Takes work for the time after the operation. */
type CleanUp = (work: () => Promise<void>) => void;

type FilesOf = Pick<Checkout, 'root' | 'commit' | 'open'>;

/** A source whose revision is known, but whose files may still be elsewhere. */
interface LocatedSource {
  revision: string;
  /** Gets the files. */
  fetch(references: ResolvedRevisions, cleanUp: CleanUp): Promise<FilesOf>;
}

/** Runs operations with the files of application sources. */
export class SourceCheckout {
  readonly #context: CheckoutContext;

  constructor(context: CheckoutContext) {
    this.#context = context;
  }

  /**
   * Runs `work` with the files of a source.
   *
   * @param cached Looks for a result that is known already. It is called before and after waiting for the repository,
   * because another request for the same result may have been first.
   */
  async run<T>(
    request: CheckoutRequest,
    cached: (revision: string, references: ResolvedRevisions, isFirst: boolean) => Promise<T | undefined>,
    work: (checkout: Checkout) => Promise<T>,
  ): Promise<T> {
    const { noCache, signal } = request;
    const located = await this.#locate(request);
    const references = await this.#resolveReferences(request);
    const { revision } = located;
    const known = noCache ? undefined : await cached(revision, references, true);
    if (known !== undefined) return known;
    return this.#withCleanUp(async (cleanUp, release) => {
      const { metrics, slots } = this.#context;
      const done = metrics.pendingRequest(request.repo.repo ?? '');
      cleanUp(async () => done());
      const start = performance.now();
      const giveBack = await slots.acquire(signal);
      cleanUp(async () => giveBack());
      metrics.parallelismWait(performance.now() - start);
      const files = await located.fetch(references, cleanUp);
      const now = noCache ? undefined : await cached(revision, references, false);
      if (now !== undefined) return now;
      return work({ ...files, revision, references, release });
    });
  }

  /** Runs `work` with files that a user sent and that are in the directory `root` already. */
  async runWithFiles<T>(
    request: CheckoutRequest,
    root: string,
    revision: string,
    work: (checkout: Checkout) => Promise<T>,
  ): Promise<T> {
    const { source, signal } = request;
    await this.#rejectEscapingLink('streamed files', () => findEscapingLink(root, [], signal));
    const references = await this.#resolveReferences(request);
    return this.#withCleanUp(async (cleanUp, release) => {
      const commit = 'streamed';
      const others = await this.#checkOutClones(request, { commit }, references, cleanUp);
      const open = async (): Promise<OpenedSource> => {
        others.assertReady();
        const finding = appDirectory(root, source.path ?? '');
        return { appPath: await withContext('failed to get app path', finding), signature: '' };
      };
      return work({ root, commit, open, revision, references, release });
    });
  }

  async #withCleanUp<T>(work: (cleanUp: CleanUp, release: () => Promise<void>) => Promise<T>): Promise<T> {
    const cleanUps: (() => Promise<void>)[] = [];
    const release = async (): Promise<void> => {
      for (let next = cleanUps.pop(); next; next = cleanUps.pop()) {
        await next().catch((error: unknown) => {
          this.#context.logger.error(`Failed to release repo lock: ${causeText(error)}`);
        });
      }
    };
    try {
      return await work((cleanUp) => cleanUps.push(cleanUp), release);
    } finally {
      await release();
    }
  }

  #locate(request: CheckoutRequest): Promise<LocatedSource> {
    if (isOciSource(request.source)) return this.#locateImage(request);
    if (isChartSource(request.source)) return this.#locateChart(request);
    return this.#locateCommit(request);
  }

  /** A client for the repository of an image, and the digest that a revision stands for. */
  async resolveImage(
    repo: Repository,
    revision: string,
    noRevisionCache: boolean,
    signal?: AbortSignal,
  ): Promise<{ client: OciClient; digest: string }> {
    let client: OciClient;
    try {
      client = await OciClient.create(repo, this.#context.oci);
    } catch (error) {
      throw wrapError('failed to initialize oci client', error);
    }
    try {
      return { client, digest: await client.resolveRevision(revision, noRevisionCache, signal) };
    } catch (error) {
      throw wrapError(`failed to resolve revision ${quote(revision)}`, error);
    }
  }

  async #locateImage(request: CheckoutRequest): Promise<LocatedSource> {
    const { repo, source, noCache, noRevisionCache, signal } = request;
    const { client, digest } = await this.resolveImage(repo, request.revision, noRevisionCache, signal);
    return {
      revision: digest,
      fetch: async (references, cleanUp) => {
        if (noCache) await client.cleanCache(digest, signal);
        const { path: root, close } = await client.extract(digest, signal);
        cleanUp(close);
        await this.#rejectEscapingLink('oci image', () => findEscapingLink(root, [], signal));
        const appPath = await appDirectory(root, source.path ?? '');
        const open = await this.#withReferences(request, digest, appPath, references, cleanUp);
        return { root, commit: digest, open };
      },
    };
  }

  /** A client for a repository with charts, by default in a registry when it looks like one. */
  helmRepository(
    repo: Repository,
    isOci = repo.enableOCI === true || isHelmOciRepo(repo.repo ?? ''),
  ): HelmRepository {
    return new HelmRepository(repo, isOci, this.#context.helm);
  }

  async #locateChart(request: CheckoutRequest): Promise<LocatedSource> {
    const { repo, source, noCache, noRevisionCache, signal } = request;
    const { chart = '', helm } = source;
    const repository = this.helmRepository(repo);
    const version = await repository.resolveRevision(chart, request.revision, noRevisionCache, signal);
    return {
      revision: version,
      fetch: async (references, cleanUp) => {
        if (noCache) await repository.cleanCache(chart, version, signal);
        const passCredentials = helm?.passCredentials === true;
        const { path: root, close } = await repository.extract(chart, version, passCredentials, signal);
        cleanUp(close);
        await this.#rejectEscapingLink('chart', () => findEscapingLink(root, [], signal));
        const open = await this.#withReferences(request, version, root, references, cleanUp);
        return { root, commit: version, open };
      },
    };
  }

  /** Checks out the other sources of an application whose own files are not in a clone. */
  async #withReferences(
    request: CheckoutRequest,
    commit: string,
    appPath: string,
    references: ResolvedRevisions,
    cleanUp: CleanUp,
  ): Promise<() => Promise<OpenedSource>> {
    const others = await this.#checkOutClones(request, { commit }, references, cleanUp);
    return async () => {
      others.assertReady();
      return { appPath, signature: '' };
    };
  }

  async #locateCommit(request: CheckoutRequest): Promise<LocatedSource> {
    const { repo, source, noRevisionCache, hasMultipleSources, signal } = request;
    const { git } = this.#context;
    const { client, commit } = await git.resolve(repo, request.revision, {
      useCache: !noRevisionCache,
      tagPrefix: source.tagPrefix,
      signal,
    });
    return {
      revision: commit,
      fetch: async (references, cleanUp) => {
        const main = { client, commit };
        const others = await this.#checkOutClones(request, main, references, cleanUp);
        const { root } = client;
        return {
          root,
          commit: hasMultipleSources
            ? commit
            : await withContext('failed to get commit SHA', client.currentCommit(signal)),
          open: async () => {
            others.assertReady();
            const verified = await this.#verify(client, commit, request);
            return { ...verified, appPath: await appDirectory(root, source.path ?? '') };
          },
        };
      },
    };
  }

  async #verify(
    client: GitClient,
    commit: string,
    { revision, sourceIntegrity, signal }: CheckoutRequest,
  ): Promise<Omit<OpenedSource, 'appPath'>> {
    const { keyring, logger } = this.#context;
    // The name of a tag is needed to find its signature.
    const report = await verifyGitSource(
      sourceIntegrity,
      client,
      revision || commit,
      { keyring, logger },
      signal,
    );
    const target = (await client.isAnnotatedTag(commit, signal)) ? revision : commit;
    return { integrity: report?.result, signature: await client.verificationOutput(target, signal) };
  }

  async #rejectEscapingLink(what: string, search: () => Promise<string | undefined>): Promise<void> {
    if (this.#context.allowEscapingLinks) return;
    const file = await search();
    if (file === undefined) return;
    this.#context.logger.warn(`${what} contains out-of-bounds symlink`, { file });
    throw new ArgoError('PERMISSION_DENIED', `${what} contains out-of-bounds symlinks. file: ${file}`);
  }

  // Other sources of the application

  /** Finds the commits of the sources that value files name. They are part of the key for cached results. */
  async #resolveReferences(request: CheckoutRequest): Promise<Map<string, string>> {
    const commits = new Map<string, string>();
    for (const { target, url } of referencedSources(request)) {
      if (commits.has(url)) continue;
      commits.set(url, await this.#resolveReference(target, request));
    }
    return commits;
  }

  async #resolveReference({ Repo, TargetRevision }: RefTarget, request: CheckoutRequest): Promise<string> {
    const { noRevisionCache, signal } = request;
    try {
      return (await this.#context.git.resolve(Repo, TargetRevision, { useCache: !noRevisionCache, signal }))
        .commit;
    } catch (error) {
      // The details may be about a repository that the user must not know.
      const problem = `ailed to get git client for repo ${Repo.repo ?? ''}`;
      this.#context.logger.error(`F${problem}: ${causeText(error)}`);
      throw new ArgoError(error instanceof ArgoError ? error.code : 'GIT_FAILED', `f${problem}`, {
        cause: error,
      });
    }
  }

  /**
   * Checks out the application's own repository and those of its other sources. Everybody does that in the same
   * order, so that two applications never wait for each other. Problems with the other sources are thrown by
   * `assertReady`, because they belong to the application and not to the repository.
   */
  async #checkOutClones(
    request: CheckoutRequest,
    own: OwnFiles,
    references: ResolvedRevisions,
    cleanUp: CleanUp,
  ): Promise<{ assertReady(): void }> {
    const { git } = this.#context;
    const { repo, allowConcurrent, noCache, signal } = request;
    let problem: { error: unknown } | undefined;
    const checkOut = async (clone: Clone): Promise<void> => {
      const { depth, isMain } = clone;
      const options = { depth, allowConcurrent: !isMain || allowConcurrent, signal };
      cleanUp(await git.checkOut(clone.client, clone.commit, options));
      await this.#rejectEscapingLink('repository', () =>
        git.escapingLink(clone.client, clone.commit, noCache),
      );
    };
    const { client, commit } = own;
    const clones: Clone[] = client ? [{ client, commit, depth: repo.depth ?? 0, isMain: true }] : [];
    try {
      clones.push(...(await this.#referencedClones(request, own, references)));
    } catch (error) {
      problem = { error };
    }
    for (const clone of clones.sort((a, b) => (a.client.root < b.client.root ? -1 : 1))) {
      try {
        await checkOut(clone);
      } catch (error) {
        if (clone.isMain) throw error;
        problem ??= { error };
      }
    }
    return {
      assertReady() {
        if (problem) throw problem.error;
      },
    };
  }

  /** The clones for the other sources, without the one that is checked out for the application anyway. */
  async #referencedClones(
    request: CheckoutRequest,
    own: OwnFiles,
    references: ResolvedRevisions,
  ): Promise<Clone[]> {
    const ownUrl = normalizeGitUrl(own.client?.repoUrl ?? request.source.repoURL);
    const seen = new Map<string, NamedReference>();
    const clones: Clone[] = [];
    for (const reference of referencedSources(request)) {
      const { target, url } = reference;
      const commit = references.get(url) ?? '';
      const previous = seen.get(url);
      if (previous) {
        if (previous.target.TargetRevision === target.TargetRevision) continue;
        const other = await this.#resolveReference(target, request);
        if (other === commit) continue;
        const [first, second] = [describe(reference, other), describe(previous, commit)];
        throw invalid(
          `cannot reference multiple revisions for the same repository (${first} while ${second})`,
        );
      }
      seen.set(url, reference);
      if (url === ownUrl) {
        if (commit === own.commit) continue;
        const main = `the application references ${quote(request.revision)} which resolves to ${quote(own.commit)}`;
        throw invalid(
          `cannot reference a different revision of the same repository (${describe(reference, commit)} while ${main})`,
        );
      }
      const depth = target.Repo.depth ?? 0;
      clones.push({ client: this.#context.git.client(target.Repo), commit, depth, isMain: false });
    }
    return clones;
  }
}

/** What the application itself uses. Without a client its files are not in a clone. */
interface OwnFiles {
  client?: GitClient;
  commit: string;
}

interface Clone {
  client: GitClient;
  commit: string;
  depth: number;
  isMain: boolean;
}

interface NamedReference {
  name: string;
  target: RefTarget;
  /** Normalized URL of the repository. */
  url: string;
}

const describe = ({ name, target }: NamedReference, commit: string): string =>
  `${name} references ${quote(target.TargetRevision)} which resolves to ${quote(commit)}`;

const invalid = (problem: string): ArgoError => new ArgoError('INVALID_ARGUMENT', problem);

/** The sources that the value files and file parameters of an application name. Throws for unknown ones. */
function referencedSources(request: CheckoutRequest): NamedReference[] {
  const { source, hasMultipleSources, refSources = {} } = request;
  if (!hasMultipleSources || !source.helm) return [];
  const { valueFiles = [], fileParameters = [] } = source.helm;
  const files = [...valueFiles, ...fileParameters.map(({ path = '' }) => path)];
  const names = new Set(files.map(referenceOf).filter((name) => name !== undefined));
  return [...names].map((name) => {
    const target = Object.hasOwn(refSources, name) ? refSources[name] : undefined;
    if (!target) throw invalid(unknownReference(name, Object.keys(refSources)));
    if (target.Chart) {
      throw invalid(
        "source has a 'chart' field defined, but Helm charts are not yet not supported for 'ref' sources",
      );
    }
    return { name, target, url: normalizeGitUrl(target.Repo.repo ?? '') };
  });
}

const unknownReference = (name: string, known: readonly string[]): string =>
  known.length === 0
    ? `source referenced ${quote(name)}, but no source has a 'ref' field defined`
    : `source referenced ${quote(name)}, which is not one of the available sources (${[...known].sort().join(', ')})`;
