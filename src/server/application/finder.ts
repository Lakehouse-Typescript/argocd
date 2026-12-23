/** Finds the application that a request is about, if the user may do with it what the request asks for. */
import type { Application, AppProject } from '../../api/types.ts';
import { projectOf } from '../../application/index.ts';
import { throwIfAborted } from '../../async.ts';
import { usernameOf } from '../../auth/index.ts';
import { errorMessage, isArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import type { Logger } from '../../log.ts';
import {
  ApplicationNotAllowedToUseProjectError,
  getAppProject,
  isNamespaceEnabled,
  namespaceNotPermittedError,
  rbacName,
} from '../../project/index.ts';
import type { ServerCall } from '../../rpc/index.ts';
import { StatusError } from '../../settings/index.ts';
import { permissionDenied } from '../access.ts';
import type { ApplicationContext, User } from './context.ts';
import type { ApplicationObjects } from './objects.ts';

/** How requests name an application. */
export interface ApplicationReference {
  readonly name?: string | undefined;
  /** Namespace of Argo CD by default. */
  readonly appNamespace?: string | undefined;
  /** The project in which the user expects the application. */
  readonly project?: string | undefined;
}

/** An application together with its project, to which everything from global projects was added. */
export interface FoundApplication {
  readonly application: Application;
  readonly project: AppProject;
}

/** Name of the user for logs and events. */
export const nameOfUser = ({ claims }: Pick<ServerCall, 'claims'>): string =>
  usernameOf(claims) || 'Unknown user';

const notFound = (name: string): StatusError =>
  new StatusError('NotFound', `applications.argoproj.io ${quote(name)} not found`);

/** Finds applications for users. */
export class ApplicationFinder {
  readonly #context: ApplicationContext;
  readonly #objects: ApplicationObjects;

  constructor(context: ApplicationContext, objects: ApplicationObjects) {
    this.#context = context;
    this.#objects = objects;
  }

  /** The application as the watch has reported it. */
  known(call: User, action: string, reference: ApplicationReference): Promise<FoundApplication> {
    return this.#find(call, action, reference, async (namespace, name) => {
      const application = this.#context.applications.get(`${namespace}/${name}`);
      if (application === undefined) throw notFound(name);
      return application;
    });
  }

  /** The application as it is stored at this moment. */
  stored(
    call: User,
    action: string,
    reference: ApplicationReference,
    resourceVersion?: string,
  ): Promise<FoundApplication> {
    return this.#find(call, action, reference, (namespace, name) =>
      this.#objects.get(namespace, name, call.signal, resourceVersion),
    );
  }

  /** The given namespace, or that of Argo CD. */
  namespaceOf(namespace: string | undefined): string {
    return namespace || this.#context.namespace;
  }

  /** Whether applications may be in the namespace. */
  isEnabled(namespace: string): boolean {
    const { namespace: own, applicationNamespaces } = this.#context;
    return isNamespaceEnabled(namespace, own, applicationNamespaces);
  }

  /** The object of the access policies about an application. */
  rbacNameOf(application: Application): string {
    const { name = '', namespace = '' } = application.metadata;
    return rbacName(this.#context.namespace, projectOf(application), namespace, name);
  }

  /** True when the user may do something with the application. */
  allows(call: Pick<ServerCall, 'claims'>, action: string, application: Application): boolean {
    return this.#context.access.allows(call, 'applications', action, this.rbacNameOf(application));
  }

  /** Throws a `PermissionDenied` status that says what is not allowed. */
  require(call: Pick<ServerCall, 'claims'>, action: string, application: Application): void {
    this.#context.access.require(call, 'applications', action, this.rbacNameOf(application));
  }

  /**
   * The project of an application. The error does not tell whether there is such a project, so that nobody can find out
   * the names of projects.
   */
  projectOf(application: Application, logger: Logger = this.#context.logger): AppProject {
    try {
      return getAppProject(application, this.#context.projectContext);
    } catch (error) {
      const { project = '' } = application.spec;
      const isExpected =
        error instanceof ApplicationNotAllowedToUseProjectError || isArgoError(error, 'NOT_FOUND');
      if (!isExpected)
        logger.warn(`error getting app project: ${errorMessage(error)}`, { project, security: 2 });
      const message = `app is not allowed in project ${quote(project)}, or the project does not exist`;
      throw new StatusError('InvalidArgument', message);
    }
  }

  /**
   * Users that name a project get to know whether the application exists in it, if they may access it there. All others
   * get the same answer for missing applications and for those that they may not access.
   */
  async #find(
    call: User,
    action: string,
    { name = '', appNamespace, project = '' }: ApplicationReference,
    load: (namespace: string, name: string) => Promise<Application>,
  ): Promise<FoundApplication> {
    const { access, namespace: ownNamespace } = this.#context;
    const namespace = this.namespaceOf(appNamespace);
    const logger = this.#context.logger.with({ user: nameOfUser(call), application: name, namespace });
    const get = async (): Promise<Application> => {
      if (!this.isEnabled(namespace)) throw namespaceNotPermittedError(namespace);
      return load(namespace, name);
    };
    const refused = (appProject: string): void =>
      logger.warn(`user tried to ${action} application which they do not have access to`, {
        project: appProject,
        security: 2,
      });

    if (project !== '') {
      const object = rbacName(ownNamespace, project, namespace, name);
      if (!access.allows(call, 'applications', action, object)) {
        refused(project);
        // Otherwise the time until the answer would tell whether there is such an application.
        await get().catch(() => undefined);
        throw permissionDenied();
      }
    }
    let application: Application;
    try {
      application = await get();
    } catch (error) {
      throwIfAborted(call.signal);
      if (!isArgoError(error, 'NOT_FOUND')) logger.error(`failed to get application: ${errorMessage(error)}`);
      else if (project !== '') throw notFound(name);
      else logger.warn('application does not exist');
      throw permissionDenied();
    }
    // The application may be in another project than the user said.
    if (!this.allows(call, action, application)) {
      refused(application.spec.project);
      throw project === '' ? permissionDenied() : notFound(name);
    }
    const actual = projectOf(application);
    if (project !== '' && project !== actual) {
      const text = `user tried to ${action} application in project ${project}, but the application is in project ${actual}`;
      logger.warn(text, { project: actual, security: 2 });
      throw notFound(name);
    }
    return { application, project: this.projectOf(application, logger) };
  }
}
