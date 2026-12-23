/** Selects applications from a list, for the API and the CLI. An empty filter selects all. */
import type { Application, ApplicationSet } from '../api/types.ts';
import { DEFAULT_PROJECT, projectOf, sourceOf } from '../application/index.ts';
import { StatusError } from '../settings/status-error.ts';

/** Applications of one of the projects. */
export function filterByProjects<A extends Pick<Application, 'spec'>>(
  apps: readonly A[],
  projects: readonly string[],
): readonly A[] {
  if (projects.length === 0) return apps;
  const wanted = new Set(projects);
  return apps.filter((app) => wanted.has(projectOf(app)));
}

/** Application sets that create applications in one of the projects. */
export function filterAppSetsByProjects(
  appSets: readonly ApplicationSet[],
  projects: readonly string[],
): readonly ApplicationSet[] {
  if (projects.length === 0) return appSets;
  const wanted = new Set(projects);
  return appSets.filter(({ spec }) => wanted.has(spec.template.spec.project || DEFAULT_PROJECT));
}

/** Applications with one of the names; `namespace/name` only selects the one in that namespace. */
export function filterByNames<A extends Pick<Application, 'metadata'>>(
  apps: readonly A[],
  names: readonly string[],
): readonly A[] {
  if (names.length === 0) return apps;
  const wanted = new Set(names);
  return apps.filter(({ metadata: { name = '', namespace = '' } }) =>
    [name, `${namespace}/${name}`].some((candidate) => wanted.has(candidate)),
  );
}

/** Applications whose first source is this very repository URL. */
export const filterByRepo = <A extends Pick<Application, 'spec'>>(apps: readonly A[], repo: string) =>
  repo === '' ? apps : apps.filter(({ spec }) => sourceOf(spec).repoURL === repo);

/** Applications whose first source has this path. */
export const filterByPath = <A extends Pick<Application, 'spec'>>(apps: readonly A[], path: string) =>
  path === '' ? apps : apps.filter(({ spec }) => sourceOf(spec).path === path);

/** Applications that deploy to a cluster, given by server URL or name. */
export const filterByCluster = <A extends Pick<Application, 'spec'>>(apps: readonly A[], cluster: string) =>
  cluster === ''
    ? apps
    : apps.filter(({ spec: { destination } }) => [destination.server, destination.name].includes(cluster));

/** The first application with a name. Throws NOT_FOUND. */
export function filterByName<A extends Pick<Application, 'metadata'>>(
  apps: readonly A[],
  name: string,
): readonly A[] {
  if (name === '') return apps;
  const app = apps.find(({ metadata }) => metadata.name === name);
  if (app === undefined) throw new StatusError('NotFound', `application '${name}' not found`);
  return [app];
}
