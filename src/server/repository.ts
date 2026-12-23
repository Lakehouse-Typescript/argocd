/** `repository.RepositoryService`: repositories, their credentials and what is in them. */
import type { Application, ConnectionState, RefTarget, Repository, RepositoryList } from '../api/types.ts';
import { hasMultipleSources } from '../application/index.ts';
import { mapConcurrent } from '../async.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { sameUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { compareStrings, withoutEmpty } from '../json/index.ts';
import {
  getAppProjectByName,
  getRefSources,
  isSourcePermitted,
  parseQualifiedName,
} from '../project/index.ts';
import type { HelmChartsResponse, Refs, RepoAppDetailsResponse } from '../repo/types.ts';
import {
  type messages,
  type RepositoryService,
  RpcError,
  type ServerCall,
  type ServerExtra,
  Status,
} from '../rpc/index.ts';
import {
  causeText,
  hasCredentials,
  type Repositories,
  StatusError,
  sanitizedRepository,
  withCredentials,
  wrapCause,
} from '../settings/index.ts';
import { permissionDenied, type ServerContext, scopedObject } from './context.ts';
import { withStatus } from './errors.ts';
import { isSourceInHistory } from './source-history.ts';
import { isSameSpec, specIsDifferent } from './spec-difference.ts';

type Context = Pick<
  ServerContext,
  | 'access'
  | 'applications'
  | 'appState'
  | 'database'
  | 'logger'
  | 'namespace'
  | 'now'
  | 'projectContext'
  | 'repoService'
  | 'settings'
>;

/** Repositories that are read, or those that the hydrator writes to. */
interface Kind {
  readonly resource: 'repositories' | 'write-repositories';
  readonly store: Repositories;
  /** For messages. */
  readonly name: string;
  readonly shortName: string;
}

/** How many repositories are tried at the same time for a list. */
const MAX_CONNECTIONS = 50;

const objectOf = ({ project, repo }: Pick<Repository, 'project' | 'repo'>): string =>
  scopedObject(project, repo);

/** Implements the service. */
export class RepositoryServer implements RepositoryService<ServerExtra> {
  readonly #context: Context;
  readonly #reading: Kind;
  readonly #writing: Kind;
  readonly #hydratorEnabled: boolean;

  /** @param hydratorEnabled Without the hydrator, the methods for repositories to write to do not work. */
  constructor(context: Context, hydratorEnabled: boolean) {
    const { repositories, writeRepositories } = context.database;
    this.#context = context;
    this.#hydratorEnabled = hydratorEnabled;
    this.#reading = { resource: 'repositories', store: repositories, name: 'repository', shortName: 'repo' };
    this.#writing = {
      resource: 'write-repositories',
      store: writeRepositories,
      name: 'write repository',
      shortName: 'write repo',
    };
  }

  #requireHydrator(): Kind {
    if (this.#hydratorEnabled) return this.#writing;
    throw new RpcError(Status.Unimplemented, 'hydrator is disabled');
  }

  // Reading

  list(query: messages.RepoQuery, call: ServerCall): Promise<RepositoryList> {
    return this.listRepositories(query, call);
  }

  async listRepositories(query: messages.RepoQuery, call: ServerCall): Promise<RepositoryList> {
    return { metadata: {}, items: await this.#list(this.#reading, query, call) };
  }

  async listWriteRepositories(query: messages.RepoQuery, call: ServerCall): Promise<RepositoryList> {
    return { metadata: {}, items: await this.#list(this.#requireHydrator(), query, call) };
  }

  /** The repositories that the user may see, without credentials. */
  #visible({ resource, store }: Kind, call: ServerCall): Repository[] {
    return store
      .list()
      .map(sanitizedRepository)
      .filter((repository) => this.#context.access.allows(call, resource, 'get', objectOf(repository)));
  }

  async #list(kind: Kind, query: messages.RepoQuery, call: ServerCall): Promise<Repository[]> {
    const key = ({ project = '', repo }: Repository): string => `${project}/${repo}`;
    const items = this.#visible(kind, call).sort((a, b) => compareStrings(key(a), key(b)));
    return mapConcurrent(items, MAX_CONNECTIONS, (repository) => this.#withState(repository, query, call));
  }

  /** Adds whether the repository can be reached. */
  async #withState(
    repository: Repository,
    { forceRefresh = false }: messages.RepoQuery,
    { signal }: ServerCall,
  ): Promise<Repository> {
    return { ...repository, connectionState: await this.#connectionState(repository, forceRefresh, signal) };
  }

  async #connectionState(
    { repo: url, project = '' }: Repository,
    isForced: boolean,
    signal: AbortSignal,
  ): Promise<ConnectionState> {
    const { appState, database, logger, now } = this.#context;
    if (!isForced) {
      const known = await appState.getRepoConnectionState(url, project).catch(() => undefined);
      if (known !== undefined) return known;
    }
    const attemptedAt = `${new Date(now()).toISOString().slice(0, 19)}Z`;
    let state: ConnectionState = { status: 'Successful', message: '', attemptedAt };
    try {
      await this.#test(database.repositories.get(url, project), signal);
    } catch (error) {
      // This user does not wait any more, which says nothing about the repository.
      signal.throwIfAborted();
      state = { ...state, status: 'Failed', message: `Unable to connect to repository: ${causeText(error)}` };
    }
    try {
      await appState.setRepoConnectionState(url, project, state);
    } catch (error) {
      logger.warn(`getConnectionState cache set error ${url}: ${causeText(error)}`);
    }
    return state;
  }

  async #test(repo: Repository, signal: AbortSignal): Promise<void> {
    await this.#context.repoService.testRepository({ repo }, { signal });
  }

  get(query: messages.RepoQuery, call: ServerCall): Promise<Repository> {
    return this.#get(this.#reading, query, call);
  }

  async getWrite(query: messages.RepoQuery, call: ServerCall): Promise<Repository> {
    return this.#get(this.#requireHydrator(), query, call);
  }

  async #get(kind: Kind, query: messages.RepoQuery, call: ServerCall): Promise<Repository> {
    const { repo: url = '' } = query;
    const repository = select(this.#visible(kind, call), query);
    if (!kind.store.exists(url, repository.project))
      throw new StatusError('NotFound', `${kind.shortName} '${url}' not found`);
    return this.#withState(repository, query, call);
  }

  // What is in a repository

  /** The repository with its credentials, if the user may see it. */
  #find(url: string, project: string, call: ServerCall): Repository {
    const repository = this.#stored(this.#reading, url, project);
    this.#context.access.require(call, 'repositories', 'get', objectOf(repository));
    return repository;
  }

  #stored({ store }: Kind, url: string, project: string | undefined): Repository {
    try {
      return store.get(url, project);
    } catch {
      throw permissionDenied();
    }
  }

  async listRefs({ repo = '', appProject = '' }: messages.RepoQuery, call: ServerCall): Promise<Refs> {
    const request = { repo: this.#find(repo, appProject, call) };
    return this.#context.repoService.listRefs(request, { signal: call.signal });
  }

  async listOciTags({ repo = '', appProject = '' }: messages.RepoQuery, call: ServerCall): Promise<Refs> {
    const request = { repo: this.#find(repo, appProject, call) };
    return this.#context.repoService.listOciTags(request, { signal: call.signal });
  }

  async getHelmCharts(
    { repo = '', appProject = '' }: messages.RepoQuery,
    call: ServerCall,
  ): Promise<HelmChartsResponse> {
    const request = { repo: this.#find(repo, appProject, call) };
    return this.#context.repoService.getHelmCharts(request, { signal: call.signal });
  }

  /** Finds the directories that could be the source of an application. */
  async listApps(query: messages.RepoAppsQuery, call: ServerCall): Promise<messages.RepoAppsResponse> {
    const { access, repoService } = this.#context;
    const { repo: url = '', revision = '', appName = '', appProject = '' } = query;
    const repo = this.#find(url, appProject, call);
    // Looking for applications is work and runs tools, so it is only for those who may use the result.
    const object = `${appProject}/${appName}`;
    const canUse = ['create', 'update'].some((action) => access.allows(call, 'applications', action, object));
    if (!canUse) throw permissionDenied();
    this.#requirePermitted(url, appProject);
    const { apps = {} } = await repoService.listApps({ repo, revision }, { signal: call.signal });
    return { items: Object.entries(apps).map(([path, type]) => ({ path, type })) };
  }

  /** The parameters that a source has, for forms. */
  async getAppDetails(
    query: messages.RepoAppDetailsQuery,
    call: ServerCall,
  ): Promise<RepoAppDetailsResponse> {
    const { access, applications, database, namespace, repoService, settings } = this.#context;
    const { source, appName = '', appProject = '', sourceIndex = 0, versionId = 0 } = query;
    if (source === undefined) throw missingPayload();
    const repo = this.#find(source.repoURL, appProject, call);
    const object = scopedObject(appProject, appName);
    access.require(call, 'applications', 'get', object);
    const { name, namespace: appNamespace } = parseQualifiedName(appName, namespace);
    const app = applications.get(`${appNamespace}/${name}`);
    if (app === undefined) {
      // Somebody fills in the form for a new application.
      access.require(call, 'applications', 'create', object);
    } else if (
      app.spec.project !== appProject ||
      // Otherwise users could look into every repository that the project allows.
      !isSourceInHistory(app, source, sourceIndex, versionId)
    )
      throw permissionDenied();
    this.#requirePermitted(source.repoURL, appProject);

    return repoService.getAppDetails(
      {
        repo,
        source,
        repos: await database.listHelmRepositories(),
        kustomizeOptions: settings.getKustomizeSettings(),
        helmOptions: settings.getHelmSettings(),
        appName,
        refSources: await this.#refSources(app, appProject),
      },
      { signal: call.signal },
    );
  }

  async #refSources(app: Application | undefined, project: string): Promise<Record<string, RefTarget>> {
    if (app === undefined || !hasMultipleSources(app.spec)) return {};
    const { repositories } = this.#context.database;
    try {
      const find = async (url: string): Promise<Repository> => repositories.get(url, project);
      return Object.fromEntries(await getRefSources(app.spec.sources ?? [], project, find));
    } catch (error) {
      throw wrapCause('failed to get ref sources', error);
    }
  }

  #requirePermitted(repoURL: string, projectName: string): void {
    const project = withStatus(() => getAppProjectByName(projectName, this.#context.projectContext));
    if (!isSourcePermitted(project, { repoURL }))
      throw new StatusError(
        'PermissionDenied',
        `repository '${repoURL}' not permitted in project '${projectName}'`,
      );
  }

  // Creating

  create(request: messages.RepoCreateRequest, call: ServerCall): Promise<Repository> {
    return this.createRepository(request, call);
  }

  async createRepository(
    { repo, upsert }: messages.RepoCreateRequest,
    call: ServerCall,
  ): Promise<Repository> {
    if (repo === undefined) throw missingPayload();
    this.#context.access.require(call, 'repositories', 'create', objectOf(repo));
    // Others could find out about the credentials of a repository that belongs to a project.
    if (!repo.project) await this.#test(this.#withStoredCredentials(repo), call.signal);
    return this.#create(this.#reading, repo, upsert ?? false, call);
  }

  async createWriteRepository(
    { repo, upsert }: messages.RepoCreateRequest,
    call: ServerCall,
  ): Promise<Repository> {
    const kind = this.#requireHydrator();
    if (repo === undefined) throw missingPayload();
    this.#context.access.require(call, kind.resource, 'create', objectOf(repo));
    if (!hasCredentials(repo)) throw new StatusError('InvalidArgument', 'missing credentials in request');
    await this.#test(repo, call.signal);
    return this.#create(kind, repo, upsert ?? false, call);
  }

  #withStoredCredentials(repository: Repository): Repository {
    if (hasCredentials(repository)) return repository;
    const credentials = this.#context.database.repositories.getCredentials(repository.repo);
    return credentials ? withCredentials(repository, credentials) : repository;
  }

  async #create(kind: Kind, wanted: Repository, upsert: boolean, call: ServerCall): Promise<Repository> {
    const { store, name } = kind;
    try {
      return answerOf(await store.create(wanted, call.signal));
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw error;
    }
    let existing: Repository;
    try {
      existing = store.get(wanted.repo, wanted.project);
    } catch (error) {
      throw new StatusError('Internal', `unable to check existing repository details: ${causeText(error)}`);
    }
    // Neither the type that everybody means nor the last connection make a difference.
    if (kind === this.#reading) existing = { ...existing, type: existing.type || 'git' };
    if (isSameSpec('v1alpha1.Repository', withoutState(existing), withoutState(wanted)))
      return answerOf(existing);
    if (upsert) return this.#update(kind, wanted, call);
    throw specIsDifferent(name, 'v1alpha1.Repository', withoutState(existing), withoutState(wanted));
  }

  // Changing

  update(request: messages.RepoUpdateRequest, call: ServerCall): Promise<Repository> {
    return this.updateRepository(request, call);
  }

  async updateRepository({ repo }: messages.RepoUpdateRequest, call: ServerCall): Promise<Repository> {
    if (repo === undefined) throw missingPayload();
    return this.#update(this.#reading, repo, call);
  }

  async updateWriteRepository({ repo }: messages.RepoUpdateRequest, call: ServerCall): Promise<Repository> {
    const kind = this.#requireHydrator();
    if (repo === undefined) throw missingPayload();
    return this.#update(kind, repo, call);
  }

  async #update(kind: Kind, wanted: Repository, call: ServerCall): Promise<Repository> {
    const { resource, store } = kind;
    const existing = this.#stored(kind, wanted.repo, wanted.project);
    // Where it is and where it will be.
    for (const repository of [existing, wanted])
      this.#context.access.require(call, resource, 'update', objectOf(repository));
    await store.update(wanted, call.signal);
    return answerOf(wanted);
  }

  delete(query: messages.RepoQuery, call: ServerCall): Promise<messages.RepoResponse> {
    return this.deleteRepository(query, call);
  }

  async deleteRepository(query: messages.RepoQuery, call: ServerCall): Promise<messages.RepoResponse> {
    const { appState, logger } = this.#context;
    const { repo, project = '' } = this.#findToDelete(this.#reading, query, call);
    try {
      await appState.setRepoConnectionState(repo, project, undefined);
    } catch (error) {
      logger.error(`error invalidating cache: ${causeText(error)}`);
    }
    await this.#reading.store.delete(repo, project, call.signal);
    return {};
  }

  async deleteWriteRepository(query: messages.RepoQuery, call: ServerCall): Promise<messages.RepoResponse> {
    const kind = this.#requireHydrator();
    const { repo, project } = this.#findToDelete(kind, query, call);
    await kind.store.delete(repo, project, call.signal);
    return {};
  }

  #findToDelete(kind: Kind, query: messages.RepoQuery, call: ServerCall): Repository {
    const repository = select(this.#visible(kind, call), query);
    this.#context.access.require(call, kind.resource, 'delete', objectOf(repository));
    return repository;
  }

  // Trying

  async validateAccess(query: messages.RepoAccessQuery, call: ServerCall): Promise<messages.RepoResponse> {
    const repository = repositoryOf(query);
    this.#context.access.require(call, 'repositories', 'create', objectOf(repository));
    await this.#test(this.#withStoredCredentials(repository), call.signal);
    return {};
  }

  async validateWriteAccess(
    query: messages.RepoAccessQuery,
    call: ServerCall,
  ): Promise<messages.RepoResponse> {
    const { resource } = this.#requireHydrator();
    const { insecureOCIForceHttp: _ignored, ...repository } = repositoryOf(query);
    this.#context.access.require(call, resource, 'create', objectOf(repository));
    await this.#test(repository, call.signal);
    return {};
  }
}

const missingPayload = (): StatusError => new StatusError('InvalidArgument', 'missing payload in request');

const answerOf = ({ repo, type, name }: Repository): Repository => ({
  repo,
  ...(type && { type }),
  ...(name && { name }),
});

function withoutState({ connectionState: _state, ...repository }: Repository): Repository {
  return repository;
}

/**
 * Chooses among the repositories that a user may see. A project is only needed when there are several with the same
 * URL, as older clients do not send one.
 */
function select(
  repositories: readonly Repository[],
  { repo = '', appProject = '' }: messages.RepoQuery,
): Repository {
  const found = repositories.filter((repository) => sameUrl(repository.repo, repo));
  const [first] = found;
  if (first === undefined) throw permissionDenied();
  if (found.length === 1 && appProject === '') return first;
  const match = found.find(({ project = '' }) => project === appProject);
  if (match !== undefined) return match;
  throw new ArgoError(
    'NOT_FOUND',
    `repository not found for url ${quote(repo)} and project ${quote(appProject)}`,
  );
}

/** The repository that a request describes field by field. */
function repositoryOf(query: messages.RepoAccessQuery): Repository {
  return {
    repo: query.repo ?? '',
    ...withoutEmpty<Repository>({
      type: query.type,
      name: query.name,
      project: query.project,
      username: query.username,
      password: query.password,
      bearerToken: query.bearerToken,
      sshPrivateKey: query.sshPrivateKey,
      insecure: query.insecure,
      tlsClientCertData: query.tlsClientCertData,
      tlsClientCertKey: query.tlsClientCertKey,
      enableOCI: query.enableOci,
      githubAppPrivateKey: query.githubAppPrivateKey,
      githubAppID: query.githubAppID,
      githubAppInstallationID: query.githubAppInstallationID,
      githubAppEnterpriseBaseUrl: query.githubAppEnterpriseBaseUrl,
      proxy: query.proxy,
      gcpServiceAccountKey: query.gcpServiceAccountKey,
      insecureOCIForceHttp: query.insecureOciForceHttp,
      useAzureWorkloadIdentity: query.useAzureWorkloadIdentity,
      azureServicePrincipalClientId: query.azureServicePrincipalClientId,
      azureServicePrincipalClientSecret: query.azureServicePrincipalClientSecret,
      azureServicePrincipalTenantId: query.azureServicePrincipalTenantId,
      azureActiveDirectoryEndpoint: query.azureActiveDirectoryEndpoint,
    }),
  };
}
