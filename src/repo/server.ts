/** The repo server: fetches the sources of applications and generates their manifests. */
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApplicationSource,
  ApplicationSpec,
  ChartDetails,
  OCIMetadata,
  Repository,
  RevisionMetadata,
} from '../api/types.ts';
import {
  drySourceOf,
  hasMultipleSources,
  isChartSource,
  isOciSource,
  isRefSource,
  sourcesOf,
} from '../application/index.ts';
import { ArgoError, isArgoError, withContext } from '../errors.ts';
import { fileErrorText } from '../files.ts';
import { AskPassServer } from '../git/askpass.ts';
import { type CredentialContext, credentialContext } from '../git/creds.ts';
import { GpgKeyring, gpgHomeFromEnv } from '../git/gpg.ts';
import { isCommitSha, isTruncatedCommitSha } from '../git/revision.ts';
import { verifyGitSource } from '../git/source-integrity.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getString } from '../json/index.ts';
import { KeyedMutex, Semaphore } from '../locks.ts';
import { type Logger, silentLogger } from '../log.ts';
import { hasStatusCause, RpcError } from '../rpc/status.ts';
import { causeText, StatusError } from '../settings/status-error.ts';
import { userAgent } from '../version.ts';
import { describeSource } from './app-details.ts';
import { MemoryCache } from './cache.ts';
import { type Checkout, type CheckoutRequest, SourceCheckout } from './checkout.ts';
import { RepositoryContents, requireRepo } from './contents.ts';
import { AppPathMissingError } from './files.ts';
import { discoverApplications, type GenerateContext, generateManifests } from './generate.ts';
import { GitRepositories } from './git-repositories.ts';
import { chartDetails, isHelmOciRepo } from './helm-repository.ts';
import { ValueFileGlobError } from './helm-values.ts';
import { KeyringWatcher } from './keyring-watcher.ts';
import { ManifestCache } from './manifest-cache.ts';
import { noMetrics, type RepoMetrics } from './metrics.ts';
import { OciClient, type OciClientContext } from './oci-client.ts';
import { PackageCache } from './packages.ts';
import { listSockets } from './plugin-client.ts';
import { pluginSocketsFromEnv } from './plugin-protocol.ts';
import type { PluginContext } from './plugins.ts';
import { cacheKeys, manifestKey, RepoCache } from './repo-cache.ts';
import { updateRevisionForPaths } from './revision-changes.ts';
import {
  DEFAULT_LAYER_TYPES,
  DEFAULT_LIMITS,
  type RepoServerOptions,
  type SizeLimits,
} from './server-options.ts';
import { allowsConcurrentProcessing } from './source.ts';
import { receiveManifestRequest } from './stream.ts';
import type {
  AppList,
  CallOptions,
  GitDirectoriesRequest,
  GitDirectoriesResponse,
  GitFilesRequest,
  GitFilesResponse,
  HelmChartsRequest,
  HelmChartsResponse,
  ListAppsRequest,
  ListRefsRequest,
  ManifestRequest,
  ManifestRequestWithFiles,
  ManifestResponse,
  OciDirectoriesRequest,
  OciDirectoriesResponse,
  OciFilesRequest,
  OciFilesResponse,
  PluginList,
  Refs,
  RepoAppDetailsResponse,
  RepoServerAppDetailsQuery,
  RepoServerRevisionChartDetailsRequest,
  RepoServerRevisionMetadataRequest,
  RepoService,
  ResolveRevisionRequest,
  ResolveRevisionResponse,
  TestRepositoryRequest,
  TestRepositoryResponse,
  UpdateRevisionForPathsRequest,
  UpdateRevisionForPathsResponse,
} from './types.ts';

/** Everything a running server consists of. */
interface Parts {
  root: string;
  isRootTemporary: boolean;
  askPass: AskPassServer;
  watcher: KeyringWatcher | undefined;
  keyring: GpgKeyring;
  credentials: CredentialContext;
  cache: RepoCache;
  manifests: ManifestCache;
  git: GitRepositories;
  charts: PackageCache;
  images: PackageCache;
  oci: OciClientContext;
  checkout: SourceCheckout;
  contents: RepositoryContents;
  limits: SizeLimits;
  metrics: RepoMetrics;
  plugins: Omit<PluginContext, 'signal'>;
  usesGeneratePaths: boolean;
  logger: Logger;
}

/** Generates manifests, and answers questions about the repositories they come from. */
export class RepoServer implements RepoService {
  readonly #parts: Parts;
  readonly #closing = new AbortController();
  readonly #running = new Set<Promise<unknown>>();
  #closed: Promise<void> | undefined;

  private constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Starts a repo server. Without options it works alone, with public repositories and known credentials. */
  static async start(options: RepoServerOptions = {}): Promise<RepoServer> {
    const cleanUps: (() => Promise<void>)[] = [];
    try {
      return new RepoServer(await createParts(options, cleanUps));
    } catch (error) {
      for (const cleanUp of cleanUps.reverse()) await cleanUp();
      throw error;
    }
  }

  async generateManifest(request: ManifestRequest, options?: CallOptions): Promise<ManifestResponse> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      const { git, checkout, manifests } = this.#parts;
      const { applicationSource: source, repo, revision = '', noCache = false } = request;
      requireSource(source);
      const noRevisionCache = noCache || request.noRevisionCache === true;
      const hasOthers = request.hasMultipleSources === true;
      const isRemote = isOciSource(source) || isChartSource(source);
      if (hasOthers && !source.path && !isRemote && isRefSource(source)) {
        const { commit } = await git.resolve(repo, revision, { useCache: !noRevisionCache, signal });
        return { revision: commit };
      }
      const wanted = { ...checkoutRequest(request, signal), noCache, noRevisionCache };
      return checkout.run(
        wanted,
        (commit, references, isFirst) =>
          manifests.find(manifestKey(request, commit, references), commit, isFirst),
        async (files) =>
          hasOthers && !source.path && !source.chart
            ? { revision: files.commit }
            : this.#generate(request, files, signal),
      );
    });
  }

  async #generate(
    request: ManifestRequest,
    checkout: Checkout,
    signal: AbortSignal,
  ): Promise<ManifestResponse> {
    const { manifests } = this.#parts;
    const { root, revision, commit } = checkout;
    const key = manifestKey(request, revision, checkout.references);
    let response: ManifestResponse;
    try {
      const { appPath, integrity, signature } = await checkout.open();
      const generated = await generateManifests(request, {
        ...this.#generateContext(signal),
        appPath,
        root,
        revision: commit,
        onFilesPacked: () => void checkout.release(),
      });
      response = {
        ...generated,
        revision: commit,
        ...(integrity ? { sourceIntegrityResult: integrity } : {}),
        ...(signature === '' ? {} : { verifyResult: signature }),
      };
    } catch (error) {
      if (!signal.aborted) await manifests.recordFailure(key, revision, error);
      throw isGlobError(error) ? new StatusError('NotFound', causeText(error), { cause: error }) : error;
    }
    await manifests.store(key, response);
    return response;
  }

  #generateContext(signal: AbortSignal): Omit<GenerateContext, 'appPath' | 'root' | 'revision'> {
    const { plugins, credentials, git, limits, usesGeneratePaths } = this.#parts;
    return {
      ...plugins,
      signal,
      credentials,
      maxCombinedSize: Number.isFinite(limits.directoryManifests) ? limits.directoryManifests : 0,
      repositories: git.paths,
      usesGeneratePaths,
    };
  }

  async generateManifestWithFiles(
    parts: AsyncIterable<ManifestRequestWithFiles>,
    options?: CallOptions,
  ): Promise<ManifestResponse> {
    return this.#run(options, async (signal) => {
      const { charts, checkout, limits } = this.#parts;
      const received: { request?: ManifestRequest; checksum: string } = { checksum: '' };
      const files = await charts.unpack(async (directory) => {
        const sizes = { maxSize: limits.streamedArchive, maxExtractedSize: limits.streamedFiles };
        const receiving = receiveManifestRequest(parts, directory, sizes, signal);
        Object.assign(received, await withContext('error receiving manifest file stream', receiving));
        return directory;
      });
      try {
        const { request, checksum } = received;
        if (!request) throw new ArgoError('INTERNAL', 'the request is missing');
        requireRepo(request.repo);
        requireSource(request.applicationSource);
        const wanted = checkoutRequest(request, signal);
        return await checkout.runWithFiles(wanted, files.path, checksum, (found) =>
          this.#generate(request, found, signal),
        );
      } finally {
        await files.close();
      }
    });
  }

  async testRepository(
    request: TestRepositoryRequest,
    options?: CallOptions,
  ): Promise<TestRepositoryResponse> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      const { type = '' } = request.repo;
      if (!['', 'git', 'helm', 'oci'].includes(type)) {
        throw new ArgoError('INVALID_ARGUMENT', `unsupported repository type ${quote(type)}`);
      }
      const step = 'error testing repository connectivity';
      await withContext(step, this.#testRepository(request.repo, signal));
      return { verifiedRepository: false };
    });
  }

  async #testRepository(repo: Repository, signal: AbortSignal): Promise<void> {
    const { git, oci, checkout } = this.#parts;
    const { type = '', enableOCI = false, repo: url = '' } = repo;
    if (type === '' || type === 'git') {
      await withContext('unable to ls-remote HEAD on repository', git.resolve(repo, 'HEAD', { signal }));
    } else if (type === 'oci') {
      await (await OciClient.create(repo, oci)).test(signal);
    } else if (enableOCI && !isHelmOciRepo(url)) {
      const problem = 'OCI Helm repository URL should include hostname and port only';
      throw new ArgoError('INVALID_ARGUMENT', problem);
    } else {
      await checkout.helmRepository(repo, enableOCI).test(signal);
    }
  }

  async resolveRevision(
    request: ResolveRevisionRequest,
    options?: CallOptions,
  ): Promise<ResolveRevisionResponse> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      const { repo, app, ambiguousRevision = '', sourceIndex = 0 } = request;
      if (!app?.spec) throw new StatusError('InvalidArgument', 'must pass a valid application');
      const { checkout, git } = this.#parts;
      const source = sourceAt(app.spec, sourceIndex);
      const revision = await (async (): Promise<string> => {
        if (isOciSource(source)) {
          return (await checkout.resolveImage(repo, ambiguousRevision, true, signal)).digest;
        }
        if (isChartSource(source)) {
          const { chart = '' } = source;
          return checkout.helmRepository(repo).resolveRevision(chart, ambiguousRevision, true, signal);
        }
        const lookUp = { useCache: !request.noRevisionCache, tagPrefix: source.tagPrefix, signal };
        return (await git.resolve(repo, ambiguousRevision, lookUp)).commit;
      })();
      return { revision, ambiguousRevision: `${ambiguousRevision} (${revision})` };
    });
  }

  async listRefs(request: ListRefsRequest, options?: CallOptions): Promise<Refs> {
    return this.#run(options, async (signal) => {
      const url = requireRepo(request.repo);
      if (normalizeGitUrl(url) === '') {
        throw new StatusError('InvalidArgument', `repository URL ${quote(url)} is invalid`);
      }
      return this.#parts.git.client(request.repo).listRefs(signal);
    });
  }

  async listOciTags(request: ListRefsRequest, options?: CallOptions): Promise<Refs> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      const creating = OciClient.create(request.repo, this.#parts.oci);
      const client = await withContext('error creating oci client', creating);
      return { tags: await client.tags(false, signal) };
    });
  }

  async listApps(request: ListAppsRequest, options?: CallOptions): Promise<AppList> {
    return this.#run(options, async (signal) => {
      const url = requireRepo(request.repo);
      const { cache, git, metrics, plugins } = this.#parts;
      const { repo, revision = '', enabledSourceTypes } = request;
      const { client, commit } = await withContext(
        'error setting up git client and resolving given revision',
        git.resolve(repo, revision, { signal }),
      );
      const key = cacheKeys.apps(url, commit);
      const known = await cache.recall<Record<string, string>>(key);
      if (known) return { apps: known };
      const done = metrics.pendingRequest(url);
      try {
        const checkingOut = git.checkOut(client, commit, { depth: repo.depth, signal });
        const release = await withContext('error acquiring repository lock', checkingOut);
        try {
          const { root } = client;
          const place = { ...plugins, appPath: root, root, env: [], signal };
          const finding = discoverApplications(enabledSourceTypes, place);
          const apps = Object.fromEntries(await withContext('error discovering applications', finding));
          await cache.remember(key, apps);
          return { apps };
        } finally {
          await release();
        }
      } finally {
        done();
      }
    });
  }

  async listPlugins(options?: CallOptions): Promise<PluginList> {
    return this.#run(options, async () => {
      const { socketDirectory } = this.#parts.plugins;
      const sockets = await listSockets(socketDirectory).catch((error: unknown) => {
        const problem = `failed to get plugins from dir ${socketDirectory}, error=${fileErrorText(error)}`;
        throw new ArgoError('INTERNAL', problem, { cause: error });
      });
      return { items: sockets.map((name) => ({ name: name.replace(/\.sock$/, '') })) };
    });
  }

  async getAppDetails(
    request: RepoServerAppDetailsQuery,
    options?: CallOptions,
  ): Promise<RepoAppDetailsResponse> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      const { cache, checkout } = this.#parts;
      const { repo, source, refSources, noCache = false } = request;
      requireSource(source);
      const { appName, trackingMethod, enabledSourceTypes, kustomizeOptions, helmOptions } = request;
      const context = [appName, trackingMethod, enabledSourceTypes, kustomizeOptions, helmOptions];
      const wanted: CheckoutRequest = {
        repo,
        source,
        revision: source.targetRevision ?? '',
        refSources,
        hasMultipleSources: Object.keys(refSources ?? {}).length > 0,
        noCache,
        noRevisionCache: noCache || request.noRevisionCache === true,
        allowConcurrent: allowsConcurrentProcessing(source),
        signal,
      };
      try {
        return await checkout.run(
          wanted,
          (revision, references) =>
            cache.recall<RepoAppDetailsResponse>(
              cacheKeys.appDetails(source, refSources, revision, references, context),
            ),
          async (files) => {
            const details = await describeSource(request, files, this.#generateContext(signal));
            const key = cacheKeys.appDetails(source, refSources, files.revision, files.references, context);
            await cache.remember(key, details);
            return details;
          },
        );
      } catch (error) {
        const isUserMistake = error instanceof AppPathMissingError || isRevisionMissing(error);
        throw isUserMistake ? new StatusError('InvalidArgument', causeText(error), { cause: error }) : error;
      }
    });
  }

  async getRevisionMetadata(
    request: RepoServerRevisionMetadataRequest,
    options?: CallOptions,
  ): Promise<RevisionMetadata> {
    return this.#run(options, async (signal) => {
      const url = requireRepo(request.repo);
      const { cache, git, keyring, metrics, logger } = this.#parts;
      const { repo, revision = '', sourceIntegrity, checkSignature } = request;
      if (!isCommitSha(revision) && !isTruncatedCommitSha(revision)) {
        throw new ArgoError('INVALID_ARGUMENT', `revision ${revision} must be resolved`);
      }
      const key = cacheKeys.revisionMetadata(url, revision);
      const known = await cache.recall<RevisionMetadata>(key);
      // The required signatures may have changed since then.
      const isChecked =
        sourceIntegrity || checkSignature || known?.sourceIntegrityResult || known?.signatureInfo;
      if (known && !isChecked) return known;
      const done = metrics.pendingRequest(url);
      try {
        const { client } = await git.resolve(repo, revision, { signal });
        const checkingOut = git.checkOut(client, revision, { depth: repo.depth, signal });
        const release = await withContext('error acquiring repo lock', checkingOut);
        try {
          const report = await verifyGitSource(
            sourceIntegrity,
            client,
            revision,
            { keyring, logger },
            signal,
          );
          const metadata: RevisionMetadata = {
            ...(await client.revisionMetadata(revision, signal)),
            ...(report ? { sourceIntegrityResult: report.result, signatureInfo: report.description } : {}),
          };
          await cache.remember(key, metadata);
          return metadata;
        } finally {
          await release();
        }
      } finally {
        done();
      }
    });
  }

  async getOciMetadata(
    request: RepoServerRevisionChartDetailsRequest,
    options?: CallOptions,
  ): Promise<OCIMetadata> {
    return this.#run(options, async (signal) => {
      const url = requireRepo(request.repo);
      const { cache, oci } = this.#parts;
      const { revision = '' } = request;
      const key = cacheKeys.ociMetadata(url, revision);
      const known = await cache.recall<OCIMetadata>(key);
      if (known) return known;
      const client = await withContext(
        'failed to initialize oci client',
        OciClient.create(request.repo, oci),
      );
      const step = `failed to extract digest metadata for revision ${quote(revision)}`;
      const { annotations } = await withContext(step, client.manifest(revision, signal));
      const read = (name: string): string => getString(annotations, `org.opencontainers.image.${name}`);
      const metadata: OCIMetadata = Object.fromEntries(
        Object.entries({
          createdAt: read('created'),
          authors: read('authors'),
          docsUrl: read('documentation'),
          sourceUrl: read('source'),
          version: read('version'),
          description: read('description'),
        }).filter(([, value]) => value !== ''),
      );
      await cache.remember(key, metadata);
      return metadata;
    });
  }

  async getRevisionChartDetails(
    request: RepoServerRevisionChartDetailsRequest,
    options?: CallOptions,
  ): Promise<ChartDetails> {
    return this.#run(options, async (signal) => {
      const url = requireRepo(request.repo);
      const { cache, checkout } = this.#parts;
      const { name = '', revision = '' } = request;
      const key = cacheKeys.chartDetails(url, name, revision);
      const known = await cache.recall<ChartDetails>(key);
      if (known) return known;
      const repository = checkout.helmRepository(request.repo);
      const resolving = repository.resolveRevision(name, revision, true, signal);
      const version = await withContext('helm client error', resolving);
      const extracting = repository.extract(name, version, false, signal);
      const { path, close } = await withContext('error extracting chart', extracting);
      try {
        const details = await withContext('error inspecting chart', chartDetails(path));
        await cache.remember(key, details);
        return details;
      } finally {
        await close();
      }
    });
  }

  async getHelmCharts(request: HelmChartsRequest, options?: CallOptions): Promise<HelmChartsResponse> {
    return this.#run(options, async (signal) => {
      requireRepo(request.repo);
      return { items: await this.#parts.checkout.helmRepository(request.repo, false).charts(true, signal) };
    });
  }

  async getGitFiles(request: GitFilesRequest, options?: CallOptions): Promise<GitFilesResponse> {
    return this.#run(options, (signal) => this.#parts.contents.gitFiles(request, signal));
  }

  async getGitDirectories(
    request: GitDirectoriesRequest,
    options?: CallOptions,
  ): Promise<GitDirectoriesResponse> {
    return this.#run(options, (signal) => this.#parts.contents.gitDirectories(request, signal));
  }

  async getOciFiles(request: OciFilesRequest, options?: CallOptions): Promise<OciFilesResponse> {
    return this.#run(options, (signal) => this.#parts.contents.ociFiles(request, signal));
  }

  async getOciDirectories(
    request: OciDirectoriesRequest,
    options?: CallOptions,
  ): Promise<OciDirectoriesResponse> {
    return this.#run(options, (signal) => this.#parts.contents.ociDirectories(request, signal));
  }

  async updateRevisionForPaths(
    request: UpdateRevisionForPathsRequest,
    options?: CallOptions,
  ): Promise<UpdateRevisionForPathsResponse> {
    return this.#run(options, (signal) => updateRevisionForPaths(request, this.#parts, signal));
  }

  /** Runs an operation that ends when the caller or the server wants it to. */
  async #run<T>(options: CallOptions | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const closing = this.#closing.signal;
    if (closing.aborted) throw new ArgoError('UNAVAILABLE', 'the repo server is closed');
    const operation = work(options?.signal ? AbortSignal.any([closing, options.signal]) : closing);
    this.#running.add(operation);
    try {
      return await operation;
    } catch (error) {
      throw this.#toCaller(error);
    } finally {
      this.#running.delete(operation);
    }
  }

  /**
   * The error for the caller. It hides the random names of our directories: they are of no use to users, but may help
   * an attacker. A status in the chain of causes does not count, only that of the error itself.
   */
  #toCaller(error: unknown): unknown {
    if (!(error instanceof ArgoError)) return error;
    const { root, charts, images } = this.#parts;
    const withoutPaths = (text: string): string =>
      [charts.root, images.root, root].reduce(hidePathsBelow, text);
    if (error instanceof RpcError) {
      const { status, description, details } = error;
      const hidden = withoutPaths(description);
      return hidden === description ? error : new RpcError(status, hidden, { cause: error, details });
    }
    const message = withoutPaths(error.message);
    if (error instanceof StatusError)
      return message === error.message ? error : new StatusError(error.status, message, { cause: error });
    if (hasStatusCause(error)) return new StatusError('Unknown', message, { cause: error });
    return message === error.message ? error : new ArgoError(error.code, message, { cause: error });
  }

  /** Aborts all operations and deletes downloaded files. Clones stay when they have their own directory. */
  close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  async #close(): Promise<void> {
    this.#closing.abort(new ArgoError('ABORTED', 'the repo server was closed'));
    await Promise.allSettled(this.#running);
    const { askPass, watcher, charts, images, git, isRootTemporary } = this.#parts;
    await Promise.all([askPass.close(), watcher?.close(), charts.close(), images.close()]);
    if (isRootTemporary) await git.deleteAll();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Creates what a server needs. `cleanUps` gets what must be undone when a later step fails. */
async function createParts(options: RepoServerOptions, cleanUps: (() => Promise<void>)[]): Promise<Parts> {
  const { env = process.env, logger = silentLogger, metrics = noMetrics, trust, tokens, gpg } = options;
  const { pause, askPassSocket, rootDirectory, repoCacheExpirationMs = 24 * 60 * 60_000 } = options;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const root = rootDirectory ?? (await mkdtemp(join(tmpdir(), 'argocd-repo-')));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const askPass = await AskPassServer.start(askPassSocket ? { socketPath: askPassSocket } : {});
  cleanUps.push(() => askPass.close());
  const credentials = credentialContext({
    store: askPass,
    logger,
    ...(trust ? { trust } : {}),
    ...(tokens ? { tokens } : {}),
  });
  const cache = new RepoCache(options.cache ?? new MemoryCache(), {
    repoExpirationMs: repoCacheExpirationMs,
    ...(options.revisionCacheExpirationMs === undefined
      ? {}
      : { revisionExpirationMs: options.revisionCacheExpirationMs }),
    ...(options.revisionCacheLockTimeoutMs === undefined
      ? {}
      : { lockTimeoutMs: options.revisionCacheLockTimeoutMs }),
    logger,
  });
  const keyring = new GpgKeyring(gpg?.home ?? gpgHomeFromEnv(env), logger);
  const git = new GitRepositories({
    root,
    cache,
    credentials,
    gpgHome: keyring.home,
    submodules: options.submodules ?? true,
    builtInConfig: options.builtInGitConfig ?? true,
    listLimit: new Semaphore(options.gitListLimit ?? 0),
    // Every command gets all variables, and reading them from `process.env` is slow.
    env: { ...env },
    metrics,
    logger,
  });
  if (rootDirectory === undefined) cleanUps.push(() => git.deleteAll());
  else await git.restore();
  const charts = await PackageCache.create(root, repoCacheExpirationMs);
  cleanUps.push(() => charts.close());
  const images = await PackageCache.create(root);
  cleanUps.push(() => images.close());
  const agent = options.userAgent ?? userAgent('argocd-repo-server');
  const shared = { credentials, cache, locks: new KeyedMutex(), userAgent: agent, metrics, logger };
  const oci: OciClientContext = {
    ...shared,
    images,
    mediaTypes: options.ociLayerMediaTypes ?? DEFAULT_LAYER_TYPES,
    maxExtractedSize: limits.ociImage,
  };
  const checkout = new SourceCheckout({
    git,
    helm: { ...shared, charts, maxExtractedSize: limits.helmChart, maxIndexSize: limits.helmIndex },
    oci,
    keyring,
    slots: new Semaphore(options.parallelismLimit ?? 0),
    allowEscapingLinks: options.allowOutOfBoundsSymlinks === true,
    metrics,
    logger,
  });
  const includeHidden = options.includeHiddenDirectories === true;
  const pauseSettings = { afterFailures: 3, minutes: 60, requests: 0, ...pause };
  // Last, because it takes the most time.
  const watcher = gpg && (await KeyringWatcher.start(keyring, gpg.keysDirectory, logger));
  return {
    root,
    isRootTemporary: rootDirectory === undefined,
    askPass,
    watcher,
    keyring,
    credentials,
    cache,
    manifests: new ManifestCache(cache, pauseSettings, logger),
    git,
    charts,
    images,
    oci,
    checkout,
    contents: new RepositoryContents({ git, checkout, cache, keyring, includeHidden, metrics, logger }),
    limits,
    metrics,
    plugins: {
      socketDirectory: options.pluginSocketDirectory ?? pluginSocketsFromEnv(env),
      excluded: options.pluginTarExclusions ?? [],
      logger,
    },
    usesGeneratePaths: options.pluginUsesGeneratePaths === true,
    logger,
  };
}

const checkoutRequest = (request: ManifestRequest, signal: AbortSignal): CheckoutRequest => {
  const { repo, applicationSource: source, refSources, sourceIntegrity } = request;
  return {
    repo,
    source,
    revision: request.revision || source.targetRevision || '',
    refSources,
    hasMultipleSources: request.hasMultipleSources === true,
    sourceIntegrity,
    noCache: request.noCache === true,
    noRevisionCache: request.noRevisionCache === true,
    allowConcurrent: allowsConcurrentProcessing(source),
    signal,
  };
};

/** The source that a request means: a negative index stands for the source that is hydrated. */
function sourceAt(spec: ApplicationSpec, index: number): ApplicationSource {
  if (spec.sourceHydrator && index < 0) return drySourceOf(spec.sourceHydrator);
  const source = sourcesOf(spec)[hasMultipleSources(spec) ? Math.max(index, 0) : 0];
  if (!source) throw new ArgoError('INVALID_ARGUMENT', `the application has no source with index ${index}`);
  return source;
}

/** Requests from the network may lack the source. */
function requireSource(source: ApplicationSource | undefined): void {
  if (!source) throw new StatusError('InvalidArgument', 'must pass a valid source');
}

/** Looks for a reason in the errors that led to this one. */
function hasCause(error: unknown, isReason: (error: unknown) => boolean): boolean {
  for (let next = error; next instanceof Error; next = next.cause) if (isReason(next)) return true;
  return false;
}

const isGlobError = (error: unknown): boolean =>
  hasCause(error, (cause) => cause instanceof ValueFileGlobError);

const isRevisionMissing = (error: unknown): boolean =>
  !(error instanceof StatusError) &&
  isArgoError(error, 'NOT_FOUND') &&
  error.message.endsWith('revision not found');

/** Replaces the entries of a directory in a text. */
function hidePathsBelow(text: string, directory: string): string {
  const [start = '', ...parts] = text.split(`${directory}/`);
  return start + parts.map((part) => part.replace(/^[^ /`]*/, '<path to cached source>')).join('');
}
