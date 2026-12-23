/** Applications in OCI registries: versions, metadata and the files of an image. */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Repository } from '../api/types.ts';
import { throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage, withContext, wrapError } from '../errors.ts';
import { type CredentialContext, proxyOf } from '../git/creds.ts';
import { isVersionConstraint, maxVersion } from '../git/revision.ts';
import type { KeyedMutex } from '../locks.ts';
import { type Logger, silentLogger } from '../log.ts';
import { helmTls } from './helm-creds.ts';
import { noMetrics, type OciOperation, type RepoMetrics } from './metrics.ts';
import {
  algorithmOf,
  type Descriptor,
  hexOf,
  type ImageManifest,
  RegistryError,
  RegistryRepository,
} from './oci-registry.ts';
import { onlyEntry, type PackageCache, type TemporaryFiles } from './packages.ts';
import { cacheKeys, type RepoCache } from './repo-cache.ts';
import { unpackFile } from './tar.ts';

const HELM_CONFIG_TYPE = 'application/vnd.cncf.helm.config.v1+json';
const HELM_LAYER_TYPE = 'application/vnd.cncf.helm.chart.content.v1.tar+gzip';
/** Images usually have two or three layers. */
const MAX_LAYERS = 10;

/** What all clients of one repo server share. */
export interface OciClientContext {
  credentials: CredentialContext;
  cache: RepoCache;
  images: PackageCache;
  /** Keeps several requests from listing the tags of the same repository at the same time. */
  locks: KeyedMutex;
  /** Media types of layers that may be unpacked. */
  mediaTypes: readonly string[];
  /** Limit for the unpacked files of an image; `Infinity` for none. */
  maxExtractedSize: number;
  userAgent: string;
  metrics?: RepoMetrics;
  logger?: Logger;
}

/** One repository of an OCI registry. */
export class OciClient {
  readonly #url: string;
  readonly #registry: RegistryRepository;
  readonly #context: OciClientContext;

  private constructor(url: string, registry: RegistryRepository, context: OciClientContext) {
    this.#url = url;
    this.#registry = registry;
    this.#context = context;
  }

  /** Throws when the URL of the repository is not valid. Does not connect yet. */
  static async create(repo: Repository, context: OciClientContext): Promise<OciClient> {
    const url = (repo.repo ?? '').replace(/^oci:\/\//, '');
    const plainHttp = repo.insecureOCIForceHttp === true;
    const { username = '', password = '' } = repo;
    const options = { username, password, plainHttp, proxy: proxyOf(repo), userAgent: context.userAgent };
    const tls = plainHttp ? {} : { tls: await helmTls(repo, context.credentials) };
    try {
      return new OciClient(url, new RegistryRepository(url, { ...options, ...tls }), context);
    } catch (error) {
      throw wrapError('failed to initialize repository', error);
    }
  }

  /** Finds the digest of a tag, a digest or a version range. */
  resolveRevision(revision: string, noCache = false, signal?: AbortSignal): Promise<string> {
    return this.#measured('resolve-revision', revision, () =>
      this.#resolveRevision(revision, noCache, signal),
    );
  }

  /** Measures a request for the metrics. */
  async #measured<T>(operation: OciOperation, revision: string, request: () => Promise<T>): Promise<T> {
    const { metrics = noMetrics } = this.#context;
    const done = metrics.ociRequest(operation, this.#url);
    try {
      return await request();
    } catch (error) {
      metrics.ociFailure(operation, this.#url, revision);
      throw error;
    } finally {
      done();
    }
  }

  async #resolveRevision(
    revision: string,
    noCache: boolean,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    try {
      return await this.#resolveDigest(revision, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (!isVersionConstraint(revision)) throw error;
    }
    const tags = await withContext('error fetching tags', this.tags(noCache, signal));
    let version: string;
    try {
      version = maxVersion(revision, tags);
    } catch (error) {
      throw wrapError('no version for constraints', error);
    }
    return this.#resolveDigest(version, signal);
  }

  async #resolveDigest(revision: string, signal: AbortSignal | undefined): Promise<string> {
    const work = this.#registry.resolve(revision, signal);
    return (await withContext(`cannot get digest for revision ${revision}`, work)).digest;
  }

  /** The tags of the repository. A plus, which tags cannot have, is an underscore in the registry. */
  tags(noCache = false, signal?: AbortSignal): Promise<string[]> {
    return this.#measured('get-tags', '', () => this.#tags(noCache, signal));
  }

  async #tags(noCache: boolean, signal: AbortSignal | undefined): Promise<string[]> {
    const { cache, locks, logger = silentLogger } = this.#context;
    const list = async (): Promise<string[]> => {
      const key = cacheKeys.ociTags(this.#url);
      const cached = noCache ? undefined : await cache.recall<string[] | null>(key);
      if (cached) return cached;
      const start = performance.now();
      const found = await withContext('failed to get tags', this.#registry.tags({ signal }));
      const tags = found.map((tag) => tag.replaceAll('_', '+'));
      logger.info('took to get tags', { seconds: (performance.now() - start) / 1000, repo: this.#url });
      await cache.rememberBriefly(key, tags);
      return tags;
    };
    return locks.run(`oci-tags|${this.#url}`, list, signal);
  }

  /** Reads the manifest of a digest. */
  manifest(digest: string, signal?: AbortSignal): Promise<ImageManifest> {
    return this.#measured('digest-metadata', digest, () => this.#manifest(digest, signal));
  }

  async #manifest(digest: string, signal: AbortSignal | undefined): Promise<ImageManifest> {
    const forDigest = (step: string) => `error ${step} oci manifest for digest ${digest}`;
    const descriptor = await withContext(forDigest('resolving'), this.#registry.resolve(digest, signal));
    return withContext(forDigest('fetching'), this.#registry.manifest(descriptor, signal));
  }

  /** Forgets the downloaded image. */
  async cleanCache(digest: string, signal?: AbortSignal): Promise<void> {
    await this.#context.images.remove(this.#packageKey(digest), signal);
  }

  /** Unpacks the files of an image, after downloading it when it is not cached. */
  extract(digest: string, signal?: AbortSignal): Promise<TemporaryFiles> {
    const step = `cannot extract contents of oci image with revision ${digest}`;
    return this.#measured('extract', digest, () =>
      this.#context.images.use(
        this.#packageKey(digest),
        (directory) => this.#download(digest, directory, signal),
        (directory) => withContext(step, this.#unpack(directory, signal)),
        signal,
      ),
    );
  }

  #packageKey(digest: string): string {
    return JSON.stringify([this.#url, digest]);
  }

  async #download(digest: string, directory: string, signal: AbortSignal | undefined): Promise<void> {
    const layer = this.#contentLayer(await this.#manifest(digest, signal));
    try {
      await writeFile(join(directory, 'type'), layer.mediaType);
      const content = await this.#registry.openBlob(layer, signal);
      await pipeline(
        content,
        verified(layer),
        createWriteStream(join(directory, 'layer')),
        signal ? { signal } : {},
      );
    } catch (error) {
      throwIfAborted(signal);
      throw new ArgoError(
        error instanceof ArgoError ? error.code : 'UNAVAILABLE',
        `could not save oci digest ${digest}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /** The layer with the files. There may be others, such as signatures. */
  #contentLayer({ configType, layers }: ImageManifest): Descriptor {
    const fail = (problem: string): ArgoError => new ArgoError('FAILED_PRECONDITION', problem);
    if (layers.length > MAX_LAYERS) {
      throw fail(`expected no more than ${MAX_LAYERS} oci layers, got ${layers.length}`);
    }
    const isContent = (type: string): boolean =>
      configType === HELM_CONFIG_TYPE ? type === HELM_LAYER_TYPE : /(?:tar\+gzip|tar\.gzip|tar)$/.test(type);
    const found = layers.filter(({ mediaType }) => isContent(mediaType));
    const forbidden = found.find(({ mediaType }) => !this.#context.mediaTypes.includes(mediaType));
    if (forbidden) {
      throw fail(`oci layer media type ${forbidden.mediaType} is not in the list of allowed media types`);
    }
    const [layer] = found;
    if (!layer || found.length > 1) {
      throw fail(`expected only a single oci content layer, got ${found.length}`);
    }
    return layer;
  }

  async #unpack(directory: string, signal: AbortSignal | undefined): Promise<TemporaryFiles> {
    const mediaType = await readFile(join(directory, 'type'), 'utf8');
    return this.#context.images.unpack(async (target) => {
      const options = {
        isCompressed: mediaType.endsWith('gzip'),
        maxSize: this.#context.maxExtractedSize,
        signal,
      };
      const unpacking = unpackFile(join(directory, 'layer'), target, options);
      await withContext('failed to perform "Push" on destination: could not decompress layer', unpacking);
      if (mediaType !== HELM_LAYER_TYPE) return target;
      const entries = await readdir(target, { withFileTypes: true });
      const chart = onlyEntry(entries, 'directory');
      if (!chart.isDirectory()) {
        throw new ArgoError('FAILED_PRECONDITION', `expected 1 directory, found ${entries.length}`);
      }
      return join(target, chart.name);
    });
  }

  /** Throws when the registry cannot be reached, or does not accept the credentials. */
  test(signal?: AbortSignal): Promise<void> {
    return this.#measured('test-repo', '', () => this.#test(signal));
  }

  async #test(signal: AbortSignal | undefined): Promise<void> {
    try {
      await this.#registry.ping(signal);
    } catch (error) {
      if (!(error instanceof RegistryError) || error.status < 400 || error.status >= 500) throw error;
      // Some registries refuse anonymous requests that are not for a repository, also when that is public.
      try {
        await this.#registry.tags({ onlyFirst: true, signal });
      } catch (second) {
        const message = `${error.message}; repository-scoped request: ${errorMessage(second)}`;
        throw new ArgoError(error.code, message, { cause: second });
      }
    }
  }
}

/** Passes the content of a blob on, and fails when it is not what the descriptor says. */
function verified({ digest, size }: Descriptor): Transform {
  const hash = createHash(algorithmOf(digest));
  let received = 0;
  const fail = (problem: string): ArgoError => new ArgoError('UNAVAILABLE', problem);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      hash.update(chunk);
      if (received > size) done(fail('trailing data'));
      else done(null, chunk);
    },
    flush(done) {
      if (received < size) done(fail('unexpected EOF'));
      else if (hash.digest('hex') !== hexOf(digest)) done(fail('mismatched digest'));
      else done();
    },
  });
}
