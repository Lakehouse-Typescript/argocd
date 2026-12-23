/** What a project allows: sources, destinations, kinds of resources and namespaces of applications. */
import type {
  Application,
  ApplicationDestination,
  ApplicationSource,
  AppProject,
  Cluster,
  ClusterResourceRestrictionItem,
  GroupKind,
  RepoCreds,
  Repository,
} from '../api/types.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { matchGlob, matchInList, matchPath } from '../glob/index.ts';
import { gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../kube/types.ts';
import { wrapCause } from '../settings/status-error.ts';

/** The parts of a cluster that destinations are compared with. */
export type ClusterIdentity = Pick<Cluster, 'server' | 'name'>;

/** Finds the clusters that belong to one project only. */
export type ProjectClusters = (projectName: string) => readonly ClusterIdentity[];

const isDenyPattern = (pattern: string): boolean => pattern.startsWith('!');

/** Matches a glob pattern; a leading `!` turns the answer around. */
function matchPattern(pattern: string, text: string, separators = ''): boolean {
  if (isDenyPattern(pattern)) return !matchGlob(pattern.slice(1), text, separators);
  return pattern === '*' || matchGlob(pattern, text, separators);
}

/** Matches a name with a `filepath.Match` pattern. Invalid patterns match nothing. */
function matchName(pattern: string, name: string): boolean {
  try {
    return matchPath(pattern, name);
  } catch {
    return false;
  }
}

const isKindInList = (resource: GroupKind, list: readonly GroupKind[]): boolean =>
  list.some((item) => matchName(item.kind, resource.kind) && matchName(item.group, resource.group));

const isNamedInList = (
  resource: GroupKind,
  name: string,
  list: readonly ClusterResourceRestrictionItem[],
): boolean =>
  list.some(
    (item) =>
      matchName(item.kind, resource.kind) &&
      matchName(item.group, resource.group) &&
      (!item.name || matchName(item.name, name)),
  );

/**
 * Whether a project allows a kind of resource. Kinds in a namespace are allowed unless the project says otherwise;
 * cluster-wide ones have to be listed, by `name` if the list names one.
 */
export function isGroupKindNamePermitted(
  project: AppProject,
  resource: GroupKind,
  name: string,
  isNamespaced: boolean,
): boolean {
  const { spec } = project;
  if (isNamespaced) {
    const allowed = spec.namespaceResourceWhitelist;
    return (
      (!allowed || isKindInList(resource, allowed)) &&
      !isKindInList(resource, spec.namespaceResourceBlacklist ?? [])
    );
  }
  return (
    isNamedInList(resource, name, spec.clusterResourceWhitelist ?? []) &&
    !isNamedInList(resource, name, spec.clusterResourceBlacklist ?? [])
  );
}

/** Whether a project allows the repository of a source. */
export function isSourcePermitted(project: AppProject, source: Pick<ApplicationSource, 'repoURL'>): boolean {
  const url = normalizeGitUrl(source.repoURL ?? '');
  let isAllowed = false;
  for (const entry of project.spec.sourceRepos ?? []) {
    const pattern = isDenyPattern(entry) ? `!${normalizeGitUrl(entry.slice(1))}` : normalizeGitUrl(entry);
    if (matchPattern(pattern, url, '/')) isAllowed = true;
    else if (isDenyPattern(pattern)) return false;
  }
  return isAllowed;
}

/** What one entry of the destinations of a project says about a destination. */
function judgeDestination(
  item: ApplicationDestination,
  target: Required<ApplicationDestination>,
): 'allow' | 'deny' | undefined {
  const { name = '', server = '', namespace = '' } = item;
  const nameMatches = target.name !== '' && matchPattern(name, target.name);
  const serverMatches = target.server !== '' && matchPattern(server, target.server);
  if (!matchPattern(namespace, target.namespace)) {
    return isDenyPattern(namespace) && (serverMatches || nameMatches) ? 'deny' : undefined;
  }
  // A cluster that is denied by name or server stays denied when the other one matches.
  if (isDenyPattern(name) && target.name !== '' && !nameMatches) return 'deny';
  if (isDenyPattern(server) && target.server !== '' && !serverMatches) return 'deny';
  if (serverMatches || nameMatches) return 'allow';
  return isDenyPattern(name) || isDenyPattern(server) ? 'deny' : undefined;
}

function isDestinationMatched(project: AppProject, target: Required<ApplicationDestination>): boolean {
  let isAllowed = false;
  for (const item of project.spec.destinations ?? []) {
    const verdict = judgeDestination(item, target);
    if (verdict === 'deny') return false;
    if (verdict === 'allow') isAllowed = true;
  }
  return isAllowed;
}

/** Whether a project allows to deploy to a namespace of a cluster. An unknown cluster is never allowed. */
export function isDestinationPermitted(
  project: AppProject,
  cluster: ClusterIdentity | undefined,
  namespace: string,
  projectClusters: ProjectClusters,
): boolean {
  if (cluster === undefined) return false;
  const { name = '', server = '' } = cluster;
  if (!isDestinationMatched(project, { name, server, namespace })) return false;
  if (!project.spec.permitOnlyProjectScopedClusters) return true;
  let clusters: readonly ClusterIdentity[];
  try {
    clusters = projectClusters(project.metadata.name ?? '');
  } catch (error) {
    throw wrapCause('could not retrieve project clusters', error);
  }
  return clusters.some((scoped) => scoped.name === name || scoped.server === server);
}

/** Whether a project allows a resource, by its kind and, for resources in a namespace, by its destination. */
export const isResourcePermitted = (
  project: AppProject,
  resource: GroupKind & { name: string; namespace: string },
  cluster: ClusterIdentity | undefined,
  projectClusters: ProjectClusters,
): boolean =>
  isGroupKindNamePermitted(project, resource, resource.name, resource.namespace !== '') &&
  (resource.namespace === '' ||
    isDestinationPermitted(project, cluster, resource.namespace, projectClusters));

/** Whether a project allows an object that is in the cluster. */
export function isLiveResourcePermitted(
  project: AppProject,
  object: KubernetesObject,
  cluster: ClusterIdentity | undefined,
  projectClusters: ProjectClusters,
): boolean {
  const { group, kind } = gvkOf(object);
  const resource = { group, kind, name: nameOf(object), namespace: namespaceOf(object) };
  return isResourcePermitted(project, resource, cluster, projectClusters);
}

/** Whether applications from the namespace of `app` may use a project. The namespace of the controller always may. */
export function isAppNamespacePermitted(
  project: AppProject,
  app: Pick<Application, 'metadata'>,
  controllerNamespace: string,
): boolean {
  const namespace = app.metadata.namespace ?? '';
  if (namespace === '' || namespace === controllerNamespace) return true;
  return matchInList(project.spec.sourceNamespaces ?? [], namespace, 'regexp');
}

/** The repositories a project allows. */
export const getPermittedRepos = <R extends Pick<Repository, 'repo'>>(
  project: AppProject,
  repositories: readonly R[],
): R[] => repositories.filter(({ repo }) => isSourcePermitted(project, { repoURL: repo }));

/** The credential templates a project allows. */
export const getPermittedReposCredentials = <C extends Pick<RepoCreds, 'url'>>(
  project: AppProject,
  credentials: readonly C[],
): C[] => credentials.filter(({ url }) => isSourcePermitted(project, { repoURL: url }));
