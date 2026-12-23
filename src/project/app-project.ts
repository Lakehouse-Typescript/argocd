/** Finds the project of an application, with everything that comes from global projects and scoped resources. */
import type {
  Application,
  ApplicationDestination,
  AppProject,
  AppProjectSpec,
  Cluster,
  LabelSelector,
  Repository,
} from '../api/types.ts';
import { projectOf } from '../application/index.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { selectorOf } from '../kube/selector.ts';
import { type Logger, silentLogger } from '../log.ts';
import { wrapCause } from '../settings/status-error.ts';
import { isAppNamespacePermitted } from './permissions.ts';

/** One entry of `globalProjects` in `argocd-cm`: projects with these labels inherit from the named project. */
export interface GlobalProjectSettings {
  projectName: string;
  labelSelector: LabelSelector;
}

/** Where projects and what belongs to them come from. All answers are read from caches. */
export interface ProjectContext {
  /** Namespace of Argo CD, which has all projects. */
  readonly namespace: string;
  /** The project with a name, `undefined` when there is none. */
  findProject(name: string): AppProject | undefined;
  getGlobalProjectsSettings(): readonly GlobalProjectSettings[];
  /** The repositories that belong to one project. */
  getProjectRepositories(project: string): readonly Repository[];
  /** The clusters that belong to one project. */
  getProjectClusters(project: string): readonly Cluster[];
  readonly logger?: Logger;
}

/** Lists of a project to which a global project adds its own entries. */
const INHERITED = [
  'clusterResourceWhitelist',
  'clusterResourceBlacklist',
  'namespaceResourceWhitelist',
  'namespaceResourceBlacklist',
  'syncWindows',
  'sourceRepos',
  'destinations',
  'destinationServiceAccounts',
] as const satisfies readonly (keyof AppProjectSpec)[];

/** The global projects a project inherits from. */
export function getGlobalProjects(project: AppProject, context: ProjectContext): AppProject[] {
  const { logger = silentLogger } = context;
  const result: AppProject[] = [];
  let settings: readonly GlobalProjectSettings[];
  try {
    settings = context.getGlobalProjectsSettings();
  } catch (error) {
    logger.warn(`Failed to get global project settings: ${errorMessage(error)}`);
    return result;
  }
  const name = project.metadata.name ?? '';
  const stored = context.findProject(name);
  for (const { projectName, labelSelector } of settings) {
    if (projectName === name) continue;
    let isSelected: boolean;
    try {
      isSelected = selectorOf(labelSelector).matches(stored?.metadata.labels ?? {});
    } catch {
      break; // Like in the original, a broken entry also hides the ones after it.
    }
    if (stored === undefined || !isSelected) continue;
    const globalProject = context.findProject(projectName);
    if (globalProject === undefined) break;
    result.push(globalProject);
  }
  return result;
}

/** Returns the project with the entries of a global project added to its lists. */
export function mergeGlobalProject(project: AppProject, globalProject: AppProject): AppProject {
  const inherited = INHERITED.flatMap((field) => {
    const added = globalProject.spec[field];
    return added && added.length > 0 ? [[field, [...(project.spec[field] ?? []), ...added]] as const] : [];
  });
  return { ...project, spec: { ...project.spec, ...Object.fromEntries(inherited) } };
}

/** Returns the project with everything it inherits from global projects. */
export const getAppVirtualProject = (project: AppProject, context: ProjectContext): AppProject =>
  getGlobalProjects(project, context).reduce(mergeGlobalProject, project);

function requireProject(name: string, context: ProjectContext): AppProject {
  const project = context.findProject(name);
  if (project === undefined) {
    throw new ArgoError(
      'NOT_FOUND',
      `error getting app project ${quote(name)}: appproject.argoproj.io ${quote(name)} not found`,
    );
  }
  return project;
}

function wrapped<T>(what: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw wrapCause(what, error);
  }
}

/**
 * The project with a name as applications see it: its own repositories and clusters are allowed, and it inherits from
 * global projects. Throws NOT_FOUND.
 */
export function getAppProjectByName(name: string, context: ProjectContext): AppProject {
  const project = requireProject(name, context);
  const repositories = wrapped('error getting project repositories', () =>
    context.getProjectRepositories(name),
  );
  const clusters = wrapped('error getting project clusters', () => context.getProjectClusters(name));
  const destinations = clusters.flatMap(({ server, namespaces = [] }): ApplicationDestination[] =>
    (namespaces.length === 0 ? ['*'] : namespaces).map((namespace) => ({ server, namespace })),
  );
  const spec: AppProjectSpec = { ...project.spec };
  if (repositories.length > 0)
    spec.sourceRepos = [...(spec.sourceRepos ?? []), ...repositories.map(({ repo }) => repo)];
  if (destinations.length > 0) spec.destinations = [...(spec.destinations ?? []), ...destinations];
  return getAppVirtualProject({ ...project, spec }, context);
}

/** Thrown when the namespace of an application is not one of the `sourceNamespaces` of its project. */
export class ApplicationNotAllowedToUseProjectError extends ArgoError {
  constructor(app: string, namespace: string, project: string) {
    super(
      'PERMISSION_DENIED',
      `application '${app}' in namespace '${namespace}' is not allowed to use project ${project}`,
    );
    this.name = 'ApplicationNotAllowedToUseProjectError';
  }
}

/** The project of an application. Throws NOT_FOUND or {@link ApplicationNotAllowedToUseProjectError}. */
export function getAppProject(app: Application, context: ProjectContext): AppProject {
  const project = getAppProjectByName(projectOf(app), context);
  if (!isAppNamespacePermitted(project, app, context.namespace)) {
    const { name = '', namespace = '' } = app.metadata;
    throw new ApplicationNotAllowedToUseProjectError(name, namespace, project.metadata.name ?? '');
  }
  return project;
}

/** A project together with the repositories and clusters that belong to it. */
export interface ProjectWithScopedResources {
  project: AppProject;
  repositories: readonly Repository[];
  clusters: readonly Cluster[];
}

/** The project with a name, what it inherits from global projects and what belongs to it. Throws NOT_FOUND. */
export function getAppProjectWithScopedResources(
  name: string,
  context: ProjectContext,
): ProjectWithScopedResources {
  const project = getAppVirtualProject(requireProject(name, context), context);
  const clusters = wrapped('error getting project clusters', () => context.getProjectClusters(name));
  const repositories = wrapped('error getting project repos', () => context.getProjectRepositories(name));
  return { project, repositories, clusters };
}

/** Finds the projects of applications, for programs that only need to know that. */
export class ProjectResolver {
  readonly #context: ProjectContext;

  constructor(context: ProjectContext) {
    this.#context = context;
  }

  /** See {@link getAppProject}. */
  getProject(app: Application): AppProject {
    return getAppProject(app, this.#context);
  }
}
