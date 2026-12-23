/** Repositories and credential templates. */
import type { RepoCreds, Repository } from '../api/types.ts';
import { isArgoError } from '../errors.ts';
import { normalizeGitUrl, normalizeGitUrlAllowInvalid, sanitizeRepoUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { type KubernetesObject, labelsOf, nameOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { deleteOrRelease } from './clusters.ts';
import type { SettingsManager } from './manager.ts';
import { secretData } from './objects.ts';
import {
  credentialsFromSecret,
  credentialsToSecret,
  hasCredentials,
  readRepository,
  repositoryFromSecret,
  repositoryToSecret,
  withCredentials,
} from './repository-secrets.ts';
import { repositorySecretName, withSecretType } from './secret-names.ts';
import { newObject, SECRET_TYPE_LABEL } from './settings-store.ts';
import { StatusError, wrapCause } from './status-error.ts';
import { formatTimestamp } from './time.ts';

interface Entry {
  readonly secret: KubernetesObject;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly project: string;
}

/** The secrets of repositories and credentials, by type. */
interface Index {
  /** The secrets that the index was made from. */
  readonly from: readonly KubernetesObject[];
  readonly repositories: readonly Entry[];
  readonly credentials: readonly Entry[];
}

/** What repositories are for. Manifests are read with the credentials for reading, and rendered ones are written. */
export type RepositoryUse = 'read' | 'write';

const NAMES = {
  read: {
    repositoryType: 'repository',
    credentialsType: 'repo-creds',
    repositoryPrefix: 'repo',
    credentialsPrefix: 'creds',
    adjective: '',
  },
  write: {
    repositoryType: 'repository-write',
    credentialsType: 'repo-write-creds',
    repositoryPrefix: 'repo-write',
    credentialsPrefix: 'creds-write',
    adjective: 'write ',
  },
} as const;

const place = (url: string): string => quote(sanitizeRepoUrl(url));

/** Reads repositories from memory and stores them in secrets. */
export class Repositories {
  readonly #settings: SettingsManager;
  readonly #use: RepositoryUse;
  readonly #logger: Logger;
  /** Credentials for reading, which the list of repositories for writing uses as well. */
  readonly #forReading: Repositories;
  #index: Index | undefined;

  constructor(settings: SettingsManager, logger: Logger, forReading?: Repositories) {
    this.#settings = settings;
    this.#logger = logger;
    this.#use = forReading ? 'write' : 'read';
    this.#forReading = forReading ?? this;
  }

  get #names() {
    return NAMES[this.#use];
  }

  #indexed(): Index {
    const from = this.#settings.store.secrets.list();
    if (this.#index?.from !== from) {
      const { repositoryType, credentialsType } = this.#names;
      const ofType = (type: string, normalize: (url: string) => string): Entry[] =>
        from
          .filter((secret) => labelsOf(secret)[SECRET_TYPE_LABEL] === type)
          .map((secret) => {
            const data = secretData(secret);
            const url = data.get('url') ?? '';
            return { secret, url, normalizedUrl: normalize(url), project: data.get('project') ?? '' };
          });
      this.#index = {
        from,
        repositories: ofType(repositoryType, normalizeGitUrlAllowInvalid),
        credentials: ofType(credentialsType, normalizeGitUrl),
      };
    }
    return this.#index;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Repositories

  /** The secret of a repository in a project. With `allowFallback`, one without a project will do. */
  #findRepository(url: string, project: string, allowFallback: boolean): Entry | undefined {
    const wanted = normalizeGitUrlAllowInvalid(url);
    if (wanted === '') return undefined;
    const candidates = this.#indexed().repositories.filter(({ normalizedUrl }) => normalizedUrl === wanted);
    const own = candidates.filter((entry) => entry.project === project);
    const shared = allowFallback ? candidates.filter((entry) => entry.project === '') : [];
    if (own.length > 1 || (own.length === 0 && shared.length > 1))
      this.#logger.warn(`Found multiple credentials for repoURL: ${sanitizeRepoUrl(url)}`);
    return own[0] ?? shared.at(-1);
  }

  /** The repository with its credentials; one with nothing but the URL when it is not known. Throws CONFIG_INVALID. */
  get(url: string, project = ''): Repository {
    const { adjective } = this.#names;
    let repository: Repository = { repo: url };
    try {
      const entry = this.#findRepository(url, project, true);
      if (entry) repository = repositoryFromSecret(entry.secret);
    } catch (error) {
      const inner =
        this.#use === 'read'
          ? wrapCause(`unable to get repository ${place(url)} from secrets backend`, error)
          : error;
      throw wrapCause(`unable to get ${adjective}repository ${place(url)}`, inner);
    }
    try {
      return this.#withCredentials(repository);
    } catch (error) {
      throw wrapCause(`unable to enrich ${adjective}repository ${place(url)} info with credentials`, error);
    }
  }

  /** Adds the credentials of the longest matching template to a repository without its own. */
  #withCredentials(repository: Repository): Repository {
    if (hasCredentials(repository)) return repository;
    let credentials: RepoCreds | undefined;
    try {
      credentials = this.getCredentials(repository.repo);
    } catch (error) {
      throw wrapCause(`failed to get repository credentials for ${place(repository.repo)}`, error);
    }
    return credentials ? { ...withCredentials(repository, credentials), inheritedCreds: true } : repository;
  }

  /** All repositories, or those of one type. Broken ones have a failed `connectionState`. */
  list(type?: string): Repository[] {
    const repositories = this.#indexed().repositories.map(({ secret }): Repository => {
      const { repository, error } = readRepository(secret);
      if (error === undefined) return repository;
      this.#logger.warn(`Error while parsing repository secret '${nameOf(secret)}': ${error.message}`);
      const message = 'Configuration error - please check the server logs';
      const attemptedAt = formatTimestamp(new Date());
      return { ...repository, connectionState: { status: 'Failed', message, attemptedAt } };
    });
    return repositories
      .filter((repository) => type === undefined || (repository.type ?? '') === type)
      .map((repository) => this.#forReading.#withCredentials(repository));
  }

  /** The repositories that belong to one project only, without credentials from templates. */
  ofProject(project: string): Repository[] {
    return this.#indexed()
      .repositories.filter(({ secret }) => secretData(secret).get('project') === project)
      .map(({ secret }) => repositoryFromSecret(secret));
  }

  /** True when a repository is stored for the project or for all of them. */
  exists(url: string, project = ''): boolean {
    return this.#findRepository(url, project, true) !== undefined;
  }

  /** Stores a new repository. Throws ALREADY_EXISTS. */
  async create(repository: Repository, signal?: AbortSignal): Promise<Repository> {
    const { repo: url, project = '' } = repository;
    const { repositoryPrefix, repositoryType } = this.#names;
    const exists = (): StatusError =>
      new StatusError('AlreadyExists', `repository ${quote(url)} already exists`);
    if (this.#findRepository(url, project, false)) throw exists();
    const name = repositorySecretName(repositoryPrefix, url, project);
    const secret = repositoryToSecret(repository, newObject('Secret', name));
    try {
      await this.#settings.store.save(withSecretType(secret, repositoryType), signal);
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw error;
      const stored = await this.#settings.store.refresh('Secret', name, signal);
      if (SECRET_TYPE_LABEL in labelsOf(stored)) throw exists();
      throw new StatusError(
        'InvalidArgument',
        `secret "${name}" doesn't have the proper "${SECRET_TYPE_LABEL}" label: please fix the secret or delete it`,
      );
    }
    return repository;
  }

  /** Replaces a repository. Throws NOT_FOUND. */
  async update(repository: Repository, signal?: AbortSignal): Promise<Repository> {
    const { repo: url, project = '' } = repository;
    const entry = this.#findRepository(url, project, false);
    if (!entry) throw new StatusError('NotFound', `repo '${url}' not found`);
    const secret = withSecretType(repositoryToSecret(repository, entry.secret), this.#names.repositoryType);
    await this.#settings.store.save(secret, signal);
    return repository;
  }

  /** Forgets a repository. A secret that Argo CD did not create stays, without the label. Throws NOT_FOUND. */
  async delete(url: string, project = '', signal?: AbortSignal): Promise<void> {
    const entry = this.#findRepository(url, project, false);
    if (!entry) throw new StatusError('NotFound', `repo '${sanitizeRepoUrl(url)}' not found`);
    await deleteOrRelease(this.#settings, entry.secret, signal);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Credential templates

  /** The template with the longest URL that the URL starts with. */
  #findCredentials(url: string): Entry | undefined {
    const wanted = normalizeGitUrl(url);
    let best: Entry | undefined;
    for (const entry of this.#indexed().credentials) {
      const { normalizedUrl } = entry;
      if (normalizedUrl === '' || !wanted.startsWith(normalizedUrl)) continue;
      const longest = best?.normalizedUrl.length ?? 0;
      if (normalizedUrl.length === longest)
        this.#logger.warn(`Found multiple credentials for repoURL: ${sanitizeRepoUrl(url)}`);
      if (normalizedUrl.length > longest) best = entry;
    }
    return best;
  }

  /** URLs of the credential templates for reading. */
  listCredentials(): string[] {
    // The original also lists those for reading when asked for those for writing.
    return this.#forReading.#indexed().credentials.map(({ url }) => url);
  }

  /** The credentials that apply to a URL. Throws CONFIG_INVALID when they cannot be read. */
  getCredentials(url: string): RepoCreds | undefined {
    const entry = this.#findCredentials(url);
    try {
      return entry && credentialsFromSecret(entry.secret);
    } catch (error) {
      const what = this.#use === 'read' ? 'get repository credentials for' : 'get repo write credentials for';
      throw wrapCause(`unable to ${what} ${place(url)} from secrets backend`, error);
    }
  }

  /** All credential templates for charts (`helm`) or for `oci` artifacts. */
  allCredentials(type: 'helm' | 'oci'): RepoCreds[] {
    try {
      return this.#indexed()
        .credentials.map(({ secret }) => secret)
        .filter((secret) => secretData(secret).get('type')?.toLowerCase() === type)
        .map(credentialsFromSecret);
    } catch (error) {
      throw wrapCause('failed to get all Helm repo creds', error);
    }
  }

  /** Stores new credentials. Throws ALREADY_EXISTS. */
  async createCredentials(credentials: RepoCreds, signal?: AbortSignal): Promise<RepoCreds> {
    const { adjective, credentialsPrefix, credentialsType } = this.#names;
    const { url } = credentials;
    const isTaken =
      this.#use === 'read'
        ? this.#findRepository(url, '', false) !== undefined
        : this.#findCredentials(url) !== undefined;
    if (isTaken)
      throw new StatusError(
        'AlreadyExists',
        `${adjective}repository credentials ${quote(url)} already exists`,
      );
    const secret = credentialsToSecret(
      credentials,
      newObject('Secret', repositorySecretName(credentialsPrefix, url)),
    );
    try {
      await this.#settings.store.save(withSecretType(secret, credentialsType), signal);
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw error;
      throw new StatusError('AlreadyExists', `repository credentials ${quote(url)} already exists`);
    }
    return credentials;
  }

  /** Replaces the credentials that apply to a URL. Throws NOT_FOUND. */
  async updateCredentials(credentials: RepoCreds, signal?: AbortSignal): Promise<RepoCreds> {
    const { secret } = this.#requireCredentials(credentials.url);
    const changed = withSecretType(credentialsToSecret(credentials, secret), this.#names.credentialsType);
    return credentialsFromSecret(await this.#settings.store.save(changed, signal));
  }

  /** Forgets the credentials that apply to a URL. Throws NOT_FOUND. */
  async deleteCredentials(url: string, signal?: AbortSignal): Promise<void> {
    await deleteOrRelease(this.#settings, this.#requireCredentials(url).secret, signal);
  }

  #requireCredentials(url: string): Entry {
    const entry = this.#findCredentials(url);
    if (entry) return entry;
    throw new StatusError('NotFound', `${this.#names.adjective}repository credentials '${url}' not found`);
  }
}
