/** Decides about the holder of a token, with the roles, groups and tokens of projects taken into account. */
import type { AppProject } from '../api/types.ts';
import { type Claims, groupsOf, userIdentifier } from '../auth/claims.ts';
import type { AccessRequest, Enforcer } from './enforcer.ts';

/** The claims that hold the groups of a user unless `scopes` of `argocd-rbac-cm` says otherwise. */
export const DEFAULT_SCOPES: readonly string[] = ['groups'];

/** Resources whose objects start with the name of a project that may have its own policies. */
const RESOURCES_OF_PROJECTS = ['applicationsets', 'applications', 'repositories', 'clusters', 'logs', 'exec'];

/** Finds a project by name without a request to the API server. */
export type ProjectLookup = (name: string) => AppProject | undefined;

/** The project and the role of a subject `proj:<project>:<role>`, or undefined for any other subject. */
export function projectRoleOf(subject: string): { project: string; role: string } | undefined {
  const [prefix, project, role, ...more] = subject.split(':');
  if (prefix !== 'proj' || project === undefined || role === undefined || more.length > 0) return undefined;
  return { project, role };
}

/** The policy text of a project: the policies of its roles, `get` on the project for each and their groups. */
export function projectPolicyText(project: AppProject): string {
  const name = project.metadata?.name ?? '';
  const lines: string[] = [];
  for (const role of project.spec?.roles ?? []) {
    const subject = `proj:${name}:${role.name}`;
    lines.push(`p, ${subject}, projects, get, ${name}, allow`, ...(role.policies ?? []));
    lines.push(...(role.groups ?? []).map((group) => `g, ${group}, ${subject}`));
  }
  return lines.join('\n');
}

/** The claims enforcer of the API server. */
export class ProjectAwareEnforcer {
  readonly #enforcer: Enforcer;
  readonly #findProject: ProjectLookup;
  /** Projects are never changed in place, so the text only has to be put together once for each. */
  readonly #policyTexts = new WeakMap<AppProject, string>();
  /** The claims that hold the groups of a user. */
  scopes = DEFAULT_SCOPES;

  constructor(enforcer: Enforcer, findProject: ProjectLookup) {
    this.#enforcer = enforcer;
    this.#findProject = findProject;
  }

  /** True when the user, a group of the user or everybody may do it. */
  enforceClaims(claims: Claims, request: AccessRequest): boolean {
    const subject = userIdentifier(claims);
    const project = this.#projectOf(request);
    const projectName = project?.metadata?.name ?? '';
    const tokenOf = projectRoleOf(subject);
    // A token of one project is worth nothing in another one.
    if (project !== undefined && tokenOf !== undefined && tokenOf.project !== projectName) return false;

    const policies = this.#enforcer.policies(projectName, project && this.#policyText(project));
    if (this.#enforcer.enforceWith(policies, subject, ...request)) return true;
    if (project !== undefined && tokenOf !== undefined) return false;
    return groupsOf(claims, this.scopes).some(
      (group) => policies.isMember(group) && this.#enforcer.enforceWith(policies, group, ...request),
    );
  }

  #projectOf([resource, , object]: AccessRequest): AppProject | undefined {
    if (resource === 'projects') return this.#findProject(object);
    const slash = object.indexOf('/');
    if (slash < 0 || !RESOURCES_OF_PROJECTS.includes(resource)) return undefined;
    return this.#findProject(object.slice(0, slash));
  }

  #policyText(project: AppProject): string {
    const known = this.#policyTexts.get(project) ?? projectPolicyText(project);
    this.#policyTexts.set(project, known);
    return known;
  }
}
