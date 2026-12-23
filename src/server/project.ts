/** `project.ProjectService`: projects, and tokens for their roles. */
import { randomUUID } from 'node:crypto';
import type { Application, AppProject, AppProjectList, JWTToken, ProjectRole } from '../api/types.ts';
import { DEFAULT_PROJECT, sourceOf } from '../application/index.ts';
import { retry } from '../async.ts';
import { isMember, optionalNumberClaim, parseUnverified, stringClaim, usernameOf } from '../auth/index.ts';
import { hasReason } from '../cluster/api-error.ts';
import { evaluateDeepLinks } from '../deeplinks/index.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { equalJson } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import {
  activeWindows,
  type EventReason,
  filterByProjects,
  getAppProjectWithScopedResources,
  getDestinationCluster,
  getGlobalProjects,
  isDestinationPermitted,
  isSourcePermitted,
  normalizeJwtTokens,
  normalizePolicies,
  removeJwtToken,
  validateJwtTokenId,
  validateProject,
} from '../project/index.ts';
import { projectPolicyText, validatePolicy } from '../rbac/index.ts';
import type { messages, ProjectService, ServerCall, ServerExtra } from '../rpc/index.ts';
import {
  causeText,
  StatusError,
  sanitizedCluster,
  sanitizedRepository,
  wrapCause,
} from '../settings/index.ts';
import type { ServerContext } from './context.ts';
import { withStatus } from './errors.ts';
import { listMetadata, toEventList } from './events.ts';
import { APPLICATIONS, EVENTS, PROJECTS } from './resource-types.ts';
import { isSameSpec, specIsDifferent } from './spec-difference.ts';

type Context = Pick<
  ServerContext,
  | 'access'
  | 'audit'
  | 'database'
  | 'kube'
  | 'logger'
  | 'namespace'
  | 'now'
  | 'projectContext'
  | 'projectLocks'
  | 'projects'
  | 'sessions'
  | 'settings'
>;

/** The kinds of resources that a project allows or forbids. */
const RESOURCE_LISTS = [
  'clusterResourceWhitelist',
  'clusterResourceBlacklist',
  'namespaceResourceWhitelist',
  'namespaceResourceBlacklist',
] as const;

const nameOf = ({ metadata }: Partial<AppProject>): string => metadata?.name ?? '';

/** Implements the service. */
export class ProjectServer implements ProjectService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  // Tokens

  createToken(
    request: messages.ProjectTokenCreateRequest,
    call: ServerCall,
  ): Promise<messages.ProjectTokenResponse> {
    return this.#withCurrent(request.project ?? '', call, (project) =>
      this.#createToken(project, request, call),
    );
  }

  async #createToken(
    project: AppProject,
    { role: roleName = '', id = '', expiresIn = 0 }: messages.ProjectTokenCreateRequest,
    call: ServerCall,
  ): Promise<messages.ProjectTokenResponse> {
    const name = nameOf(project);
    const role = roleOf(project, roleName);
    if (role === undefined)
      throw new StatusError('NotFound', `project '${name}' does not have role '${roleName}'`);
    this.#requireTokenAccess(name, role, call);
    requireNewTokenId(project, roleName, id);
    const lifetime = Number(expiresIn);
    const token = this.#context.sessions.create(`proj:${name}:${roleName}`, lifetime, id || randomUUID());
    const { claims } = parseUnverified(token);
    const expiry = optionalNumberClaim(claims, 'exp');
    const issued: JWTToken = {
      iat: optionalNumberClaim(claims, 'iat') ?? 0,
      ...(expiry && { exp: expiry }),
      id: stringClaim(claims, 'jti'),
    };
    await this.#store(withToken(project, role, issued), call.signal);
    await this.#log(project, 'ResourceCreated', 'created token', call);
    return { token };
  }

  deleteToken(
    request: messages.ProjectTokenDeleteRequest,
    call: ServerCall,
  ): Promise<messages.EmptyResponse> {
    const { project: name = '', role: roleName = '', iat = 0, id } = request;
    return this.#withCurrent(name, call, async (project) => {
      const role = roleOf(project, roleName);
      if (role === undefined) return {};
      this.#requireTokenAccess(name, role, call);
      let changed: AppProject;
      try {
        changed = withoutEmptyLists(removeJwtToken(project, roleName, { id, issuedAt: Number(iat) }));
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return {};
        throw error;
      }
      await this.#store(changed, call.signal);
      await this.#log(project, 'ResourceDeleted', 'deleted token', call);
      return {};
    });
  }

  /** Tokens are for those who may change the project, and for the members of the role. */
  #requireTokenAccess(name: string, { groups = [] }: ProjectRole, call: ServerCall): void {
    const { access } = this.#context;
    if (access.allows(call, 'projects', 'update', name)) return;
    if (!isMember(call.claims ?? {}, groups, access.scopes)) access.require(call, 'projects', 'update', name);
  }

  /** Does something with the newest version of a project, and again when somebody else changes it at that time. */
  #withCurrent<T>(name: string, call: ServerCall, work: (project: AppProject) => Promise<T>): Promise<T> {
    const attempt = async (): Promise<T> => work(this.#validated(await this.#read(name, call.signal)));
    const isRetryable = (error: unknown): boolean => hasReason(error, 'Conflict');
    return this.#context.projectLocks.exclusive(name, () =>
      retry(attempt, { attempts: 4, delayMs: 10, factor: 5, isRetryable, signal: call.signal }),
    );
  }

  // Reading

  async list(_query: messages.ProjectQuery, call: ServerCall): Promise<AppProjectList> {
    const { access, kube, namespace } = this.#context;
    const list = await kube.list(PROJECTS, { namespace, signal: call.signal });
    const items = list.items
      .map(asProject)
      .filter((project) => access.allows(call, 'projects', 'get', nameOf(project)));
    return { metadata: listMetadata(list), items };
  }

  async get({ name = '' }: messages.ProjectQuery, call: ServerCall): Promise<AppProject> {
    this.#context.access.require(call, 'projects', 'get', name);
    return normalizeJwtTokens(await this.#read(name, call.signal)).project;
  }

  async getDetailedProject(
    { name = '' }: messages.ProjectQuery,
    call: ServerCall,
  ): Promise<messages.DetailedProjectsResponse> {
    const { access, projectContext } = this.#context;
    access.require(call, 'projects', 'get', name);
    const found = withStatus(() => getAppProjectWithScopedResources(name, projectContext));
    const { project } = normalizeJwtTokens(found.project);
    return {
      globalProjects: getGlobalProjects(project, projectContext),
      project,
      repositories: found.repositories.map(sanitizedRepository),
      clusters: found.clusters.map(sanitizedCluster),
    };
  }

  async getGlobalProjects(
    query: messages.ProjectQuery,
    call: ServerCall,
  ): Promise<messages.GlobalProjectsResponse> {
    return { items: getGlobalProjects(await this.get(query, call), this.#context.projectContext) };
  }

  async getSyncWindowsState(
    { name = '' }: messages.SyncWindowsQuery,
    call: ServerCall,
  ): Promise<messages.SyncWindowsResponse> {
    const { access, logger, now } = this.#context;
    access.require(call, 'projects', 'get', name);
    const { spec } = await this.#read(name, call.signal);
    return { windows: activeWindows(spec.syncWindows, { now: new Date(now()), logger }) };
  }

  async listEvents({ name = '' }: messages.ProjectQuery, call: ServerCall): Promise<messages.EventList> {
    const { access, kube, namespace } = this.#context;
    access.require(call, 'projects', 'get', name);
    const { metadata } = await this.#read(name, call.signal);
    const fieldSelector = [
      `involvedObject.name=${metadata.name ?? ''}`,
      `involvedObject.namespace=${metadata.namespace ?? ''}`,
      `involvedObject.uid=${metadata.uid ?? ''}`,
    ].join(',');
    return toEventList(await kube.list(EVENTS, { namespace, fieldSelector, signal: call.signal }));
  }

  async listLinks(
    { name = '' }: messages.ListProjectLinksRequest,
    call: ServerCall,
  ): Promise<messages.LinksResponse> {
    const { access, logger, settings } = this.#context;
    if (!access.allows(call, 'projects', 'get', name)) {
      logger.warn('unauthorized access to project', { project: name });
      throw new ArgoError('PERMISSION_DENIED', `unauthorized access to project ${name}`);
    }
    // Links have no business with tokens.
    const { metadata, spec } = await this.#read(name, call.signal);
    let links: ReturnType<typeof settings.getDeepLinks>;
    try {
      links = settings.getDeepLinks('project');
    } catch (error) {
      throw wrapCause('failed to read application deep links from configmap', error);
    }
    const { response, errors } = evaluateDeepLinks(links, name, { project: { metadata, spec } });
    if (errors.length > 0)
      logger.error(`errorList while evaluating project deep links, ${errors.join(', ')}`);
    return response;
  }

  // Changing

  async create(
    { project: request, upsert = false }: messages.ProjectCreateRequest,
    call: ServerCall,
  ): Promise<AppProject> {
    const { access, kube, namespace } = this.#context;
    if (request === undefined) throw missingPayload();
    const name = nameOf(request);
    access.require(call, 'projects', 'create', name);
    const wanted = this.#validated(normalizePolicies(withSpec(request)));
    let created: AppProject;
    try {
      created = asProject(await kube.create(PROJECTS, toObject(wanted), { namespace, signal: call.signal }));
    } catch (error) {
      if (!hasReason(error, 'AlreadyExists')) throw error;
      const existing = await this.#existing(name, call.signal);
      if (!upsert) {
        if (isSameSpec('v1alpha1.AppProjectSpec', existing.spec, wanted.spec)) return existing;
        throw specIsDifferent('project', 'v1alpha1.AppProjectSpec', existing.spec, wanted.spec);
      }
      access.require(call, 'projects', 'update', name);
      created = await this.#store({ ...existing, spec: wanted.spec }, call.signal);
    }
    await this.#log(created, 'ResourceCreated', 'created project', call);
    return created;
  }

  async #existing(name: string, signal: AbortSignal): Promise<AppProject> {
    try {
      return await this.#read(name, signal);
    } catch (error) {
      throw new StatusError('Internal', `unable to check existing project details: ${causeText(error)}`);
    }
  }

  async update({ project: request }: messages.ProjectUpdateRequest, call: ServerCall): Promise<AppProject> {
    const { access, logger, projectLocks } = this.#context;
    if (request === undefined) throw missingPayload();
    const name = nameOf(request);
    access.require(call, 'projects', 'update', name);
    const normalized = normalizeJwtTokens(normalizePolicies(withSpec(request))).project;
    const wanted = checked(normalized, logger);
    return projectLocks.exclusive(name, async () => {
      const existing = await this.#read(name, call.signal);
      this.#requireChangeAccess(existing, wanted, call);
      await this.#requireValidApplications(existing, wanted, call.signal);
      const updated = await this.#store(wanted, call.signal);
      await this.#log(updated, 'ResourceUpdated', 'updated project', call);
      return updated;
    });
  }

  /** Who opens a project for a cluster or repository, or closes it, must be allowed to change those. */
  #requireChangeAccess(existing: AppProject, wanted: AppProject, call: ServerCall): void {
    const { access } = this.#context;
    for (const server of difference(clustersOf(wanted), clustersOf(existing)))
      access.require(call, 'clusters', 'update', server);
    for (const url of difference(wanted.spec.sourceRepos ?? [], existing.spec.sourceRepos ?? []))
      access.require(call, 'repositories', 'update', url);
    if (RESOURCE_LISTS.every((list) => equalJson(existing.spec[list] ?? [], wanted.spec[list] ?? []))) return;
    for (const server of clustersOf(wanted)) access.require(call, 'clusters', 'update', server);
  }

  /** Throws when applications that the project allows now would not be allowed any more. */
  async #requireValidApplications(before: AppProject, after: AppProject, signal: AbortSignal): Promise<void> {
    const { database } = this.#context;
    const clustersOfProject = (name: string) => database.clusters.ofProject(name);
    let sources = 0;
    let destinations = 0;
    for (const { spec } of await this.#applicationsOf(nameOf(before), signal)) {
      const source = sourceOf(spec);
      if (isSourcePermitted(before, source) && !isSourcePermitted(after, source)) sources++;
      const { destination } = spec;
      if (!destination.server && !destination.name) {
        destinations++;
        continue;
      }
      let cluster: ReturnType<typeof getDestinationCluster>;
      try {
        cluster = getDestinationCluster(destination, database);
      } catch {
        continue; // The application does not work already, so this change does not break it.
      }
      const isPermitted = (project: AppProject): boolean =>
        isDestinationPermitted(project, cluster, destination.namespace ?? '', clustersOfProject);
      if (isPermitted(before) && !isPermitted(after)) destinations++;
    }
    const parts = [
      ...(sources > 0 ? [`${sources} applications source became invalid`] : []),
      ...(destinations > 0 ? [`${destinations} applications destination became invalid`] : []),
    ];
    if (parts.length > 0)
      throw new StatusError('InvalidArgument', `as a result of project update ${parts.join(' and ')}`);
  }

  async delete({ name = '' }: messages.ProjectQuery, call: ServerCall): Promise<messages.EmptyResponse> {
    const { access, kube, namespace, projectLocks } = this.#context;
    if (name === DEFAULT_PROJECT)
      throw new StatusError('InvalidArgument', `name '${name}' is reserved and cannot be deleted`);
    access.require(call, 'projects', 'delete', name);
    return projectLocks.exclusive(name, async () => {
      const project = await this.#read(name, call.signal);
      const { length } = await this.#applicationsOf(name, call.signal);
      if (length > 0)
        throw new StatusError('InvalidArgument', `project is referenced by ${length} applications`);
      await kube.delete(PROJECTS, name, { namespace, signal: call.signal });
      await this.#log(project, 'ResourceDeleted', 'deleted project', call);
      return {};
    });
  }

  /** The applications of a project in the namespace of Argo CD, as the API server knows them at this moment. */
  async #applicationsOf(project: string, signal: AbortSignal): Promise<readonly Application[]> {
    const { kube, namespace } = this.#context;
    const { items } = await kube.list(APPLICATIONS, { namespace, signal });
    return filterByProjects(items as Partial<Application>[] as Application[], [project]);
  }

  async #read(name: string, signal: AbortSignal): Promise<AppProject> {
    const { kube, namespace } = this.#context;
    return asProject(await kube.get(PROJECTS, name, { namespace, signal }));
  }

  async #store(project: AppProject, signal: AbortSignal): Promise<AppProject> {
    const { kube, namespace, projects } = this.#context;
    const stored = asProject(await kube.update(PROJECTS, toObject(project), { namespace, signal }));
    projects.writeBack(stored);
    return stored;
  }

  #validated(project: AppProject): AppProject {
    try {
      return checked(project, this.#context.logger);
    } catch (error) {
      throw wrapCause('error validating project', error);
    }
  }

  async #log(
    project: AppProject,
    reason: EventReason,
    action: string,
    { claims }: ServerCall,
  ): Promise<void> {
    const user = usernameOf(claims) || 'Unknown user';
    const message = `${user} ${action}`;
    await this.#context.audit.logAppProjEvent(project, { type: 'Normal', reason, message, user });
  }
}

/**
 * Gives all tokens of all projects an id, and records them in both places where the versions of Argo CD look for them.
 * To be called when the server starts.
 */
export async function normalizeProjects(
  { kube, logger, namespace }: Pick<ServerContext, 'kube' | 'logger' | 'namespace'>,
  signal: AbortSignal,
): Promise<void> {
  const { items } = await kube.list(PROJECTS, { namespace, signal });
  for (const item of items) {
    const name = nameOf(asProject(item));
    let current: KubernetesObject | undefined = item;
    const normalize = async (): Promise<void> => {
      current ??= await kube.get(PROJECTS, name, { namespace, signal });
      const { project, isChanged } = normalizeJwtTokens(asProject(current));
      current = undefined;
      if (!isChanged) return;
      await kube.update(PROJECTS, toObject(project), { namespace, signal });
      logger.info(`Successfully normalized project ${name}.`);
    };
    try {
      const isRetryable = (error: unknown): boolean => hasReason(error, 'Conflict');
      await retry(normalize, { attempts: 3, delayMs: 0, isRetryable, signal });
    } catch (error) {
      logger.warn(`Failed normalize project ${name}: ${causeText(error)}`);
    }
  }
}

const missingPayload = (): StatusError =>
  new StatusError('InvalidArgument', "missing payload 'project' in request");

// The definition of the kind has a schema, so the API server has checked the types already.
const asProject = (object: KubernetesObject): AppProject => object as Partial<AppProject> as AppProject;

const toObject = ({ metadata, spec, status }: AppProject): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata,
  spec,
  ...(status && { status }),
});

/** Requests may leave out what is empty. */
const withSpec = (project: Partial<AppProject>): AppProject => ({
  ...project,
  metadata: project.metadata ?? {},
  spec: project.spec ?? {},
});

/** Checks a project, and its roles as part of the policies. Throws INVALID_ARGUMENT. */
function checked(project: AppProject, logger: ServerContext['logger']): AppProject {
  const valid = validateProject(project, logger);
  try {
    validatePolicy(projectPolicyText(valid), logger);
  } catch (error) {
    throw new StatusError('InvalidArgument', `policy syntax error: ${causeText(error)}`);
  }
  return valid;
}

function roleOf(project: AppProject, name: string): ProjectRole | undefined {
  return project.spec.roles?.find((role) => role.name === name);
}

/** The project with one more token of a role, in the form that is stored. */
function withToken(project: AppProject, role: ProjectRole, token: JWTToken): AppProject {
  const changed = { ...role, jwtTokens: [...(role.jwtTokens ?? []), token] };
  const roles = project.spec.roles?.map((one) => (one === role ? changed : one)) ?? [];
  return normalizeJwtTokens({ ...project, spec: { ...project.spec, roles } }).project;
}

const clustersOf = ({ spec }: AppProject): string[] =>
  (spec.destinations ?? []).map(({ server = '' }) => server);

/** What is in only one of the lists. */
function difference(a: readonly string[], b: readonly string[]): string[] {
  const [first, second] = [new Set(a), new Set(b)];
  return [...first, ...second].filter((item) => first.has(item) !== second.has(item));
}

/** The original quotes one status in another, and the text of the inner one names its code. */
function requireNewTokenId(project: AppProject, roleName: string, id: string): void {
  try {
    validateJwtTokenId(project, roleName, id);
  } catch (cause) {
    throw new StatusError('InvalidArgument', causeText(cause), { cause });
  }
}

/** The project without the lists that the last token has left, as Go stores it. */
function withoutEmptyLists(project: AppProject): AppProject {
  const roles = project.spec.roles?.map(({ jwtTokens, ...role }) => ({
    ...role,
    ...(jwtTokens?.length && { jwtTokens }),
  }));
  const byRole = Object.entries(project.status?.jwtTokensByRole ?? {}).map(([role, { items }]) => [
    role,
    items?.length ? { items } : {},
  ]);
  return {
    ...project,
    spec: { ...project.spec, ...(roles && { roles }) },
    status: { ...project.status, jwtTokensByRole: Object.fromEntries(byRole) },
  };
}
