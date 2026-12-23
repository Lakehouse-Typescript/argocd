/** Checks applications before they are hydrated together. */
import { posix } from 'node:path';
import type { Application, ApplicationSource, AppProject } from '../api/types.ts';
import { drySourceOf, hydrateToSourceOf, qualifiedName } from '../application/index.ts';
import type { ProjectSource } from '../controller/ports.ts';
import { ArgoError, wrapError } from '../errors.ts';
import { sanitizeRepoUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { isSourcePermitted } from '../project/permissions.ts';
import type { HydratedApplication } from './ports.ts';

/** What {@link validate} found out. */
export interface Validation {
  /** The projects of the applications by name. */
  projects: Map<string, AppProject>;
  /** The problems by the qualified name of the application. */
  errors: Map<string, unknown>;
}

/** The name of the project as it is in the spec. */
export const projectNameOf = (application: Application): string => application.spec.project ?? '';

/**
 * Checks what the projects permit, and that every application has its own directory to write to. The problem of one
 * application stops the whole group.
 */
export function validate(applications: readonly HydratedApplication[], projects: ProjectSource): Validation {
  const result: Validation = { projects: new Map(), errors: new Map() };
  const owners = new Map<string, string>();
  for (const application of applications) {
    const { sourceHydrator } = application.spec;
    const name = qualifiedName(application);
    const target = hydrateToSourceOf(sourceHydrator);
    try {
      const project = projectOf(application, projects);
      assertPermitted(project, 'application', drySourceOf(sourceHydrator));
      result.projects.set(projectNameOf(application), project);
      assertDirectory(target);
      assertPermitted(project, 'destination', target);
    } catch (error) {
      result.errors.set(name, error);
      continue;
    }
    const destination = JSON.stringify([target.repoURL, target.path]);
    const owner = owners.get(destination);
    if (owner === undefined) {
      owners.set(destination, name);
      continue;
    }
    result.errors.set(name, sameDestination(owner, target));
    result.errors.set(owner, sameDestination(name, target));
  }
  return result;
}

/** The error of an application that itself is fine, but cannot be hydrated because others in its group cannot. */
export function errorOfOthers(errors: ReadonlyMap<string, unknown>): ArgoError {
  const [first = '', ...others] = [...errors.keys()].sort();
  const text = others.length > 0 ? `and ${others.length} more have errors` : 'has an error';
  return new ArgoError('FAILED_PRECONDITION', `cannot hydrate because application ${first} ${text}`);
}

/** True for a path that means the top directory of a repository. */
export const isRootPath = (path: string): boolean => /^(?:\/|\.\/?)$/.test(posix.normalize(path));

function projectOf(application: Application, projects: ProjectSource): AppProject {
  try {
    return projects.getProject(application);
  } catch (error) {
    throw wrapError(`failed to get project ${quote(projectNameOf(application))}`, error);
  }
}

function assertPermitted(project: AppProject, kind: string, source: ApplicationSource): void {
  if (isSourcePermitted(project, source)) return;
  const text = `${kind} repo ${sanitizeRepoUrl(source.repoURL)} is not permitted in project`;
  throw new ArgoError('PERMISSION_DENIED', `${text} '${project.metadata.name ?? ''}'`);
}

/** Manifests at the top of a repository could replace files that belong to others. */
function assertDirectory({ path = '', targetRevision = '' }: ApplicationSource): void {
  if (!isRootPath(path)) return;
  const place = `(branch ${quote(targetRevision)}, path ${quote(path)})`;
  const text = `app is configured to hydrate to the repository root ${place} which is not allowed`;
  throw new ArgoError('INVALID_ARGUMENT', text);
}

const sameDestination = (other: string, { repoURL, path = '' }: ApplicationSource): ArgoError =>
  new ArgoError(
    'FAILED_PRECONDITION',
    `app ${other} hydrator uses the same destination: repo=${sanitizeRepoUrl(repoURL)}, path=${path}`,
  );
