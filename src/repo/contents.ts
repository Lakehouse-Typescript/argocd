/** Lists and reads the files of repositories and images for the generators of ApplicationSets. */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repository } from '../api/types.ts';
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { fileError, statIfExists } from '../files.ts';
import type { GitClient } from '../git/client.ts';
import { globDoublestar } from '../git/doublestar.ts';
import { type GpgKeyring, isGpgEnabled } from '../git/gpg.ts';
import { assertIntegrity, assertLegacySignature, verifyGitSource } from '../git/source-integrity.ts';
import type { Logger } from '../log.ts';
import { causeText, StatusError } from '../settings/status-error.ts';
import type { SourceCheckout } from './checkout.ts';
import { resolveInside, walk } from './files.ts';
import type { GitRepositories } from './git-repositories.ts';
import type { RepoMetrics } from './metrics.ts';
import type { OciClient } from './oci-client.ts';
import type { TemporaryFiles } from './packages.ts';
import { cacheKeys, type RepoCache } from './repo-cache.ts';
import type { Release } from './repository-lock.ts';
import type {
  GitDirectoriesRequest,
  GitDirectoriesResponse,
  GitFilesRequest,
  GitFilesResponse,
  OciDirectoriesRequest,
  OciDirectoriesResponse,
  OciFilesRequest,
  OciFilesResponse,
} from './types.ts';

/** What a {@link RepositoryContents} works with. */
export interface ContentsContext {
  git: GitRepositories;
  checkout: SourceCheckout;
  cache: RepoCache;
  keyring: GpgKeyring;
  /** Lists directories whose name starts with a dot too. */
  includeHidden: boolean;
  metrics: RepoMetrics;
  logger: Logger;
}

type GitRequest = GitFilesRequest | GitDirectoriesRequest;

/** Reads files and directories of repositories and images. */
export class RepositoryContents {
  readonly #context: ContentsContext;

  constructor(context: ContentsContext) {
    this.#context = context;
  }

  /** The files of a Git repository that match a glob. */
  async gitFiles(request: GitFilesRequest, signal?: AbortSignal): Promise<GitFilesResponse> {
    const repoUrl = requireRepo(request.repo);
    const pattern = request.path || '.';
    const { cache } = this.#context;
    const { client, commit } = await this.#resolve(request, signal);
    const key = cacheKeys.gitFiles(repoUrl, commit, {
      pattern,
      isNewGlobbing: request.NewGitFileGlobbingEnabled === true,
      ...conditions(request),
    });
    const known = await cache.recallFiles(key);
    if (known) return { map: known };
    const place = `repo ${repoUrl} with revision ${commit} pattern ${pattern}`;
    const checkoutStep = `unable to checkout git ${place}`;
    const map = await this.#withClone(request, client, commit, checkoutStep, signal, async () => {
      const options = { useDoublestar: request.NewGitFileGlobbingEnabled === true, signal };
      const paths = await internal(`unable to list files. ${place}`, client.listFiles(pattern, options));
      const outside = (path: string) =>
        this.#context.logger.warn(`${path} is outside of repository, ignoring it`, { repo: repoUrl });
      return internal(`unable to read files. ${place}`, readAll(client.root, paths, outside, signal));
    });
    await cache.rememberFiles(key, map);
    return { map };
  }

  /** The directories of a Git repository. */
  async gitDirectories(
    request: GitDirectoriesRequest,
    signal?: AbortSignal,
  ): Promise<GitDirectoriesResponse> {
    const repoUrl = requireRepo(request.repo);
    const { cache } = this.#context;
    const { client, commit } = await this.#resolve(request, signal);
    const key = cacheKeys.gitDirectories(repoUrl, commit, conditions(request));
    const known = await cache.recall<string[]>(key);
    if (known) return { paths: known };
    const checkoutStep = `unable to checkout git repo ${repoUrl} with revision ${commit}`;
    const paths = await this.#withClone(request, client, commit, checkoutStep, signal, () =>
      this.#directories(client.root, signal),
    );
    await cache.remember(key, paths);
    return { paths };
  }

  async #resolve(
    { repo, revision = '', noRevisionCache }: GitRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ client: GitClient; commit: string }> {
    const resolving = this.#context.git.resolve(repo, revision, { useCache: !noRevisionCache, signal });
    // The original leaves out the revision by mistake; the reason names it.
    return internal('unable to resolve git revision ', resolving);
  }

  async #withClone<T>(
    request: GitRequest,
    client: GitClient,
    commit: string,
    step: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const { repo, submoduleEnabled = false, sourceIntegrity, verifyCommit } = request;
    const { git, keyring, metrics, logger } = this.#context;
    const options = { submodules: submoduleEnabled, depth: repo.depth, signal };
    const done = metrics.pendingRequest(client.repoUrl);
    let release: Release | undefined;
    try {
      release = await internal(step, git.checkOut(client, commit, options));
      const report = await verifyGitSource(sourceIntegrity, client, commit, { keyring, logger }, signal);
      assertIntegrity(report?.result);
      if (report && verifyCommit && isGpgEnabled()) {
        assertLegacySignature(await client.verificationOutput(commit, signal), commit);
      }
      return await work();
    } finally {
      await release?.();
      done();
    }
  }

  /** The files of an image that match a glob. */
  async ociFiles(request: OciFilesRequest, signal?: AbortSignal): Promise<OciFilesResponse> {
    const repoUrl = requireRepo(request.repo);
    const pattern = request.glob || '.';
    const { cache, logger } = this.#context;
    const { client, digest } = await this.#resolveImage(request, signal);
    const key = cacheKeys.ociFiles(repoUrl, digest, pattern);
    const known = await cache.recallFiles(key);
    if (known) return { files: known };
    const place = `repo ${repoUrl} with revision ${digest} pattern ${pattern}`;
    const files = await this.#withImage(client, repoUrl, digest, signal, async (root) => {
      const glob = async (): Promise<string[]> => globDoublestar(root, pattern === '.' ? '**' : pattern);
      const paths: string[] = [];
      const outside = (path: string) =>
        logger.warn('skipping OCI file that does not resolve within the artifact root', { path, digest });
      for (const path of await internal(`unable to match files. ${place}`, glob())) {
        const info = await statIfExists(join(root, path));
        if (!info) outside(path);
        else if (!info.isDirectory()) paths.push(path);
      }
      return internal(`unable to read file. ${place}`, readAll(root, paths, outside, signal));
    });
    await cache.rememberFiles(key, files);
    return { files };
  }

  /** The directories of an image. */
  async ociDirectories(
    request: OciDirectoriesRequest,
    signal?: AbortSignal,
  ): Promise<OciDirectoriesResponse> {
    const repoUrl = requireRepo(request.repo);
    const { cache } = this.#context;
    const { client, digest } = await this.#resolveImage(request, signal);
    const key = cacheKeys.ociDirectories(repoUrl, digest);
    const known = await cache.recall<string[]>(key);
    if (known) return { paths: known };
    const paths = await this.#withImage(client, repoUrl, digest, signal, (root) =>
      this.#directories(root, signal),
    );
    await cache.remember(key, paths);
    return { paths };
  }

  #resolveImage(
    { repo, revision = '', noRevisionCache = false }: OciFilesRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ client: OciClient; digest: string }> {
    const resolving = this.#context.checkout.resolveImage(repo, revision, noRevisionCache, signal);
    return internal(`unable to resolve OCI revision ${revision}`, resolving);
  }

  async #withImage<T>(
    client: OciClient,
    repoUrl: string,
    digest: string,
    signal: AbortSignal | undefined,
    work: (root: string) => Promise<T>,
  ): Promise<T> {
    const step = `unable to extract OCI artifact ${repoUrl} with revision ${digest}`;
    const done = this.#context.metrics.pendingRequest(repoUrl);
    let files: TemporaryFiles | undefined;
    try {
      files = await internal(step, client.extract(digest, signal));
      return await work(files.path);
    } finally {
      await files?.close();
      done();
    }
  }

  #directories(root: string, signal: AbortSignal | undefined): Promise<string[]> {
    const { includeHidden } = this.#context;
    const list = async (): Promise<string[]> => {
      const paths: string[] = [];
      const isHidden = (_path: string, { name }: { name: string }): boolean =>
        !includeHidden && name.startsWith('.');
      for await (const { relativePath, entry } of walk(root, isHidden, signal)) {
        if (entry.isDirectory()) paths.push(relativePath);
      }
      return paths;
    };
    return internal('unable to walk directory tree', list());
  }
}

/** What else the result depends on. A result that was not verified must not be used where it has to be. */
const conditions = ({ submoduleEnabled = false, sourceIntegrity, verifyCommit = false }: GitRequest) => ({
  submoduleEnabled,
  integrity: sourceIntegrity ?? null,
  verifyCommit,
});

/** The URL of the repository. Requests from the network may lack it. */
export function requireRepo(repo: Repository | undefined): string {
  if (!repo) throw new StatusError('InvalidArgument', 'must pass a valid repo');
  return repo.repo ?? '';
}

/** Reads files. Links that lead out of the directory could show files of this server, and are left out. */
async function readAll(
  root: string,
  paths: readonly string[],
  reportOutside: (path: string) => void,
  signal: AbortSignal | undefined,
): Promise<Record<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const path of paths) {
    throwIfAborted(signal);
    const file = join(root, path);
    const target = await resolveInside(file, root);
    if (target === undefined && path !== '') reportOutside(path);
    else files.set(path, await read(file));
  }
  return Object.fromEntries(files);
}

/** Globs also find directories, which is an error as in the original. */
async function read(file: string): Promise<Uint8Array> {
  if ((await stat(file)).isDirectory())
    throw new ArgoError('INVALID_ARGUMENT', `read ${file}: is a directory`);
  return readFile(file);
}

/** Waits for a step that is not the fault of the caller when it fails. */
export async function internal<T>(step: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new StatusError('Internal', `${step}: ${causeText(fileError(error))}`, { cause: error });
  }
}
