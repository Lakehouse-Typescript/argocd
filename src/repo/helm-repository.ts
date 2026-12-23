/** Helm charts in chart repositories and in OCI registries: versions, packages and details. */
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { ChartDetails, Repository } from '../api/types.ts';
import { throwIfAborted } from '../async.ts';
import { ArgoError, withContext, wrapError } from '../errors.ts';
import { fileError } from '../files.ts';
import { type CredentialContext, proxyOf } from '../git/creds.ts';
import { basicAuth, readBody, sendRequest } from '../git/http.ts';
import { maxVersion } from '../git/revision.ts';
import { tryParseUrl } from '../git/url.ts';
import { formatUrl } from '../gotemplate/url.ts';
import { getArray, getString, isObject, type JsonObject } from '../json/index.ts';
import type { KeyedMutex } from '../locks.ts';
import { type Logger, silentLogger } from '../log.ts';
import { tryParseVersion } from '../semver/index.ts';
import { parseYaml } from '../yaml/index.ts';
import { HelmCommand } from './helm-command.ts';
import { dockerLogin, type HelmCredentials, helmCredentials, helmTls } from './helm-creds.ts';
import { RegistryRepository } from './oci-registry.ts';
import { onlyEntry, type PackageCache, type TemporaryFiles } from './packages.ts';
import { cacheKeys, type RepoCache } from './repo-cache.ts';
import { unpackFile } from './tar.ts';
import type { HelmChart } from './types.ts';

/** What all clients of one repo server share. */
export interface HelmRepositoryContext {
  credentials: CredentialContext;
  cache: RepoCache;
  charts: PackageCache;
  /** Keeps several requests from loading the same index at the same time. */
  locks: KeyedMutex;
  /** Limit for the unpacked files of a chart; `Infinity` for none. */
  maxExtractedSize: number;
  /** Limit for the index of a repository. */
  maxIndexSize: number;
  userAgent: string;
  logger?: Logger;
}

/** True for a registry such as `registry.example.com:5000/charts`, without `oci://` in front. */
export const isHelmOciRepo = (url: string): boolean =>
  url !== '' && !url.includes('://') && Boolean(tryParseUrl(`dummy://${url}`)?.host);

/** A repository with Helm charts. */
export class HelmRepository {
  readonly #repo: Repository;
  readonly #url: string;
  readonly #isOci: boolean;
  readonly #context: HelmRepositoryContext;
  readonly #logger: Logger;

  /** @param isOci The repository is in an OCI registry. */
  constructor(repo: Repository, isOci: boolean, context: HelmRepositoryContext) {
    this.#repo = repo;
    this.#url = repo.repo ?? '';
    this.#isOci = isOci;
    this.#context = context;
    this.#logger = context.logger ?? silentLogger;
  }

  /** The newest version of a chart that matches a version range. An exact version is not checked. */
  async resolveRevision(
    chart: string,
    revision: string,
    noCache = false,
    signal?: AbortSignal,
  ): Promise<string> {
    if (tryParseVersion(revision)) return revision;
    let versions: string[];
    if (this.#isOci) {
      versions = await withContext('unable to get tags', this.tags(chart, noCache, signal));
    } else {
      const charts = await this.charts(noCache, signal);
      const found = charts.find(({ name }) => name === chart);
      if (!found) throw new ArgoError('NOT_FOUND', `chart '${chart}' not found in index`);
      versions = found.versions ?? [];
    }
    try {
      return maxVersion(revision, versions);
    } catch (error) {
      throw wrapError('invalid revision', error);
    }
  }

  /** The charts in the index of the repository. */
  async charts(noCache = false, signal?: AbortSignal): Promise<HelmChart[]> {
    const { cache, locks } = this.#context;
    const key = cacheKeys.helmIndex(this.#url);
    const load = async (): Promise<HelmChart[]> => {
      const cached = noCache ? undefined : await cache.recall<HelmChart[]>(key);
      if (cached) return cached;
      const start = performance.now();
      const text = await withContext('error loading repo index', this.#loadIndex(signal));
      this.#logger.info('took to get index', { seconds: (performance.now() - start) / 1000 });
      const charts = readIndex(text);
      await cache.rememberBriefly(key, charts);
      return charts;
    };
    return locks.run(key, load, signal);
  }

  async #loadIndex(signal: AbortSignal | undefined): Promise<string> {
    const { credentials, userAgent, maxIndexSize } = this.#context;
    const { username, password } = await this.#credentials(signal);
    const response = await withContext(
      'error making HTTP request',
      sendRequest({
        url: indexUrl(this.#url),
        headers: {
          'user-agent': userAgent,
          ...(username || password ? { authorization: basicAuth(username, password) } : {}),
        },
        tls: await helmTls(this.#repo, credentials),
        proxy: proxyOf(this.#repo),
        signal,
      }),
    );
    if (response.status !== 200) {
      response.body.destroy();
      throw new ArgoError('UNAVAILABLE', `failed to get index: ${response.statusText}`);
    }
    return (await readBody(response, maxIndexSize)).toString('utf8');
  }

  #credentials(signal: AbortSignal | undefined): Promise<HelmCredentials> {
    return withContext(
      'failed to get password for helm registry',
      helmCredentials(this.#repo, this.#context.credentials, signal),
    );
  }

  /** The versions of a chart in a registry. */
  async tags(chart: string, noCache = false, signal?: AbortSignal): Promise<string[]> {
    if (!this.#isOci) {
      throw new ArgoError('FAILED_PRECONDITION', 'could not perform the action when oci is not enabled');
    }
    const { cache, locks } = this.#context;
    const url = `${this.#url}/${chart}`.replace('https://', '');
    const key = cacheKeys.helmIndex(url);
    const load = async (): Promise<string[]> => {
      const cached = noCache ? undefined : await cache.recall<string[]>(key);
      if (cached) return cached;
      const start = performance.now();
      const found = await this.#loadTags(url, signal);
      this.#logger.info('took to get tags', {
        seconds: (performance.now() - start) / 1000,
        chart,
        repo: this.#url,
      });
      // A plus, which tags cannot have, is an underscore in the registry.
      const tags = found.map((tag) => tag.replaceAll('_', '+'));
      await cache.rememberBriefly(key, tags);
      return tags;
    };
    return locks.run(key, load, signal);
  }

  async #loadTags(url: string, signal: AbortSignal | undefined): Promise<string[]> {
    const { credentials, userAgent } = this.#context;
    let { username, password } = await this.#credentials(signal);
    if (username === '' && password === '') {
      ({ username, password } = (await dockerLogin(url.split('/')[0] ?? '')) ?? { username, password });
    }
    const plainHttp = this.#repo.insecureOCIForceHttp === true;
    const tls = await helmTls(this.#repo, credentials);
    const options = { username, password, plainHttp, tls, proxy: proxyOf(this.#repo), userAgent };
    let repository: RegistryRepository;
    try {
      repository = new RegistryRepository(url, options);
    } catch (error) {
      throw wrapError('failed to initialize repository', error);
    }
    return withContext('failed to get tags', repository.tags({ signal }));
  }

  /** Forgets the downloaded package of a chart. */
  async cleanCache(chart: string, version: string, signal?: AbortSignal): Promise<void> {
    await this.#context.charts.remove(this.#packageKey(chart, version), signal);
  }

  /** Unpacks a chart, after downloading it when it is not cached. */
  async extract(
    chart: string,
    version: string,
    passCredentials = false,
    signal?: AbortSignal,
  ): Promise<TemporaryFiles> {
    const { charts, maxExtractedSize: maxSize } = this.#context;
    return charts.use(
      this.#packageKey(chart, version),
      (directory) => this.#download(chart, version, directory, passCredentials, signal),
      async (directory) => {
        const name = onlyEntry(await readdir(directory), 'file');
        const unpack = charts.unpack(async (target) => {
          await unpackFile(join(directory, name), target, { isCompressed: true, maxSize, signal });
          return join(target, directoryOf(chart));
        });
        return withContext('error untarring chart', unpack);
      },
      signal,
    );
  }

  #packageKey(chart: string, version: string): string {
    return JSON.stringify([this.#url, chart, version]);
  }

  async #download(
    chart: string,
    version: string,
    directory: string,
    passCredentials: boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.#withHelm(signal, async (helm, credentials) => {
      if (this.#isOci) {
        const plainHttp = this.#repo.insecureOCIForceHttp === true;
        const pull = helm.pullChart(this.#url, chart, version, directory, credentials, plainHttp);
        await withContext('error pulling OCI chart', pull);
      } else {
        const fetch = helm.fetchChart(this.#url, chart, version, directory, credentials, passCredentials);
        await withContext('error fetching chart', fetch);
      }
      onlyEntry(await readdir(directory), 'file');
    });
  }

  /** Runs `work` with a `helm` command that is logged in at the registry. */
  async #withHelm(
    signal: AbortSignal | undefined,
    work: (helm: HelmCommand, credentials: HelmCredentials) => Promise<void>,
  ): Promise<void> {
    const credentials = await this.#credentials(signal);
    const helm = await HelmCommand.create({ proxy: proxyOf(this.#repo), logger: this.#logger, signal });
    try {
      if (this.#isOci && credentials.username !== '' && credentials.password !== '') {
        const plainHttp = this.#repo.insecureOCIForceHttp === true;
        const login = helm.login(this.#url, credentials, plainHttp);
        await withContext('error logging into OCI registry', login);
      }
      await work(helm, credentials);
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    } finally {
      await helm.close();
    }
  }

  /** Throws when the repository cannot be reached. A registry is only tested when there are credentials. */
  async test(signal?: AbortSignal): Promise<void> {
    if (this.#isOci) await this.#withHelm(signal, async () => {});
    else await this.charts(true, signal);
  }
}

/** Where the package of a chart has its files: charts such as `team/guestbook` use the last part only. */
function directoryOf(chart: string): string {
  const name = chart.slice(chart.lastIndexOf('/') + 1);
  if (name !== '' && name !== '.' && name !== '..') return name;
  throw new ArgoError('INVALID_ARGUMENT', `invalid helm chart name '${chart}'`);
}

function indexUrl(repository: string): string {
  const url = tryParseUrl(repository);
  if (!url) throw new ArgoError('INVALID_ARGUMENT', 'error getting index URL: error parsing repository URL');
  return formatUrl({
    ...url,
    path: posix.join(url.path, 'index.yaml'),
    rawPath: posix.join(url.rawPath, 'index.yaml'),
  });
}

function readIndex(text: string): HelmChart[] {
  let index: unknown;
  try {
    index = parseYaml(text);
  } catch (error) {
    throw wrapError('error decoding index', error);
  }
  const entries = isObject(index) && isObject(index['entries']) ? index['entries'] : {};
  return Object.entries(entries).map(([name, versions]) => ({
    name,
    versions: Array.isArray(versions) ? versions.map(versionOf) : [],
  }));
}

/** YAML turns a version such as `1.5` without quotes into a number. */
function versionOf(entry: unknown): string {
  const version = isObject(entry) ? entry['version'] : undefined;
  return typeof version === 'string' ? version : typeof version === 'number' ? String(version) : '';
}

/** Reads the details of a chart that was unpacked to a directory. */
export async function chartDetails(directory: string): Promise<ChartDetails> {
  const text = await readFile(join(directory, 'Chart.yaml'), 'utf8').catch((error: unknown) => {
    throw wrapError('failed to inspect chart', fileError(error));
  });
  let chart: unknown;
  try {
    chart = parseYaml(text);
  } catch (error) {
    throw wrapError('failed to unmarshal chart', error);
  }
  const maintainers = getArray(chart, 'maintainers').filter(isObject).map(maintainerText);
  const [description, home] = [getString(chart, 'description'), getString(chart, 'home')];
  return {
    ...(description ? { description } : {}),
    ...(home ? { home } : {}),
    ...(maintainers.length > 0 ? { maintainers } : {}),
  };
}

function maintainerText(maintainer: JsonObject): string {
  const [name, email] = [getString(maintainer, 'name'), getString(maintainer, 'email')];
  return email ? `${name} <${email}>`.trim() : name;
}
