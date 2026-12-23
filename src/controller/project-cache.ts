/** Remembers projects together with everything they inherit, since every change of a live object asks for one. */
import type { Application, AppProject } from '../api/types.ts';
import { projectOf } from '../application/index.ts';
import { ArgoError, isArgoError, wrapError } from '../errors.ts';
import { getAppProjectByName, type ProjectContext } from '../project/app-project.ts';
import { isAppNamespacePermitted } from '../project/permissions.ts';
import type { ProjectSource } from './ports.ts';

/** Call {@link ProjectCache.invalidate} after changes of projects, clusters, repositories and settings. */
export class ProjectCache implements ProjectSource {
  readonly #context: ProjectContext;
  readonly #projects = new Map<string, AppProject>();

  constructor(context: ProjectContext) {
    this.#context = context;
  }

  getProject(application: Application): AppProject {
    const name = projectOf(application);
    const project = this.#projects.get(name) ?? this.#load(name);
    if (isAppNamespacePermitted(project, application, this.#context.namespace)) return project;
    const { name: appName, namespace = '' } = application.metadata;
    throw new ArgoError(
      'PERMISSION_DENIED',
      `application '${appName}' in namespace '${namespace}' is not permitted to use project '${name}'`,
    );
  }

  #load(name: string): AppProject {
    try {
      const project = getAppProjectByName(name, this.#context);
      this.#projects.set(name, project);
      return project;
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) throw error;
      throw wrapError(`could not retrieve AppProject '${name}' from cache`, error);
    }
  }

  invalidate(): void {
    this.#projects.clear();
  }
}
