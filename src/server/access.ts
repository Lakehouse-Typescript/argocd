/** Asks the access policies whether the user of a call may do something. */
import type { Claims } from '../auth/claims.ts';
import { errorMessage, isArgoError } from '../errors.ts';
import type { AccessRequest, Enforcer, ProjectAwareEnforcer } from '../rbac/index.ts';
import { StatusError } from '../settings/status-error.ts';

/** Who asks. A `ServerCall` fits; without claims it is somebody who has not logged in. */
export interface Caller {
  readonly claims?: Claims | undefined;
}

/**
 * The answer for objects that the user may not see and for those that are not there, so that nobody can find out which
 * of the two it is.
 */
export const permissionDenied = (): StatusError => new StatusError('PermissionDenied', 'permission denied');

/** The object of policies about clusters and repositories: with the project, if they belong to one. */
export const scopedObject = (project: string | undefined, name: string): string =>
  project ? `${project}/${name}` : name;

/** The access policies of `argocd-rbac-cm` and of the projects. */
export class Access {
  readonly #enforcer: Enforcer;
  readonly #projectEnforcer: ProjectAwareEnforcer;

  constructor(enforcer: Enforcer, projectEnforcer: ProjectAwareEnforcer) {
    this.#enforcer = enforcer;
    this.#projectEnforcer = projectEnforcer;
  }

  /** True when the user of the call may do it. */
  allows({ claims }: Caller, ...request: AccessRequest): boolean {
    return this.#enforcer.enforce(claims, ...request);
  }

  /** Throws a `PermissionDenied` status that names the request and the user when it is not allowed. */
  require({ claims }: Caller, ...request: AccessRequest): void {
    try {
      this.#enforcer.enforceOrThrow(claims, ...request);
    } catch (error) {
      if (!isArgoError(error, 'PERMISSION_DENIED')) throw error;
      throw new StatusError('PermissionDenied', errorMessage(error), { cause: error });
    }
  }

  /** The claims that hold the groups of a user, from `scopes` of `argocd-rbac-cm`. */
  get scopes(): readonly string[] {
    return this.#projectEnforcer.scopes;
  }
}
