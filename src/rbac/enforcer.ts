/** Decides whether a user may do something, with the policies of `argocd-rbac-cm`. */
import { type Claims, optionalNumberClaim, userIdentifier } from '../auth/claims.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type MatchMode, parsePolicy, policyCsv } from './policy.ts';
import { CompiledPolicy, PolicySet } from './policy-set.ts';

/** What policies can be about. */
export const RESOURCES = [
  'clusters',
  'projects',
  'applications',
  'applicationsets',
  'repositories',
  'write-repositories',
  'certificates',
  'accounts',
  'gpgkeys',
  'logs',
  'exec',
  'extensions',
] as const;

/** What a user can do with a resource. Some have more detail, as in `action/<group>/<kind>/<action>`. */
export const ACTIONS = [
  'get',
  'create',
  'update',
  'delete',
  'sync',
  'rollback',
  'override',
  'action',
  'invoke',
] as const;

/** Resources of which the objects are named `<project>/<object>`. */
export const PROJECT_SCOPED_RESOURCES: ReadonlySet<string> = new Set([
  'applications',
  'applicationsets',
  'logs',
  'exec',
  'clusters',
  'repositories',
]);

/** Who asks: a user, group or role by name, the claims of a token, or nobody. */
export type Subject = string | Claims | undefined;

/** One question: the resource, the action and the object. */
export type AccessRequest = readonly [resource: string, action: string, object: string];

/** Decides about a request with the claims of a token. The enforcer itself knows only names. */
export type ClaimsEnforcer = (claims: Claims, request: AccessRequest) => boolean;

/** The built-in, the user-defined and, for a project, the project's own policy, with the settings around them. */
export class Enforcer {
  readonly #logger: Logger;
  #builtinPolicy = '';
  #userPolicy = '';
  #defaultRole = '';
  #matchMode: MatchMode = 'glob';
  #isEnabled = true;
  #claimsEnforcer: ClaimsEnforcer | undefined;
  #base: CompiledPolicy[] | undefined;
  /** The policies in force, by the name of the project they are for. */
  readonly #sets = new Map<string, { projectPolicy: string; set: PolicySet }>();

  constructor(options: { logger?: Logger } = {}) {
    this.#logger = options.logger ?? silentLogger;
  }

  /** Sets the policy that comes with Argo CD. Throws when it is malformed. */
  setBuiltinPolicy(policy: string): void {
    this.#builtinPolicy = policy;
    this.#reload();
  }

  /** Sets the policy of the user. Throws when it is malformed; every request fails until it is corrected. */
  setUserPolicy(policy: string): void {
    this.#userPolicy = policy;
    this.#reload();
  }

  /** Sets the role that everybody has. The empty string means none. */
  setDefaultRole(role: string): void {
    this.#defaultRole = role;
  }

  /** Sets how policies are matched; anything but `regex` means `glob`. */
  setMatchMode(mode: string): void {
    this.#matchMode = mode === 'regex' ? 'regex' : 'glob';
    this.#forget();
  }

  /** Turns the enforcement off, which allows every request, or on again. */
  setEnabled(isEnabled: boolean): void {
    this.#isEnabled = isEnabled;
  }

  /** Sets the function that is asked first when the subject is a set of claims. */
  setClaimsEnforcer(enforcer: ClaimsEnforcer | undefined): void {
    this.#claimsEnforcer = enforcer;
  }

  /** Takes the default role, the match mode and the policies from the data of the config map `argocd-rbac-cm`. */
  applyConfig(data: Readonly<Record<string, string>>): void {
    this.setDefaultRole(data['policy.default'] ?? '');
    this.setMatchMode(data['policy.matchMode'] ?? '');
    this.setUserPolicy(policyCsv(data));
  }

  /** True when the subject or everybody may do it. */
  enforce(subject: Subject, ...request: AccessRequest): boolean {
    return this.enforceWith(this.policies(), subject, ...request);
  }

  /** Throws a `PERMISSION_DENIED` error that names the request and the user when the request is not allowed. */
  enforceOrThrow(subject: Subject, ...request: AccessRequest): void {
    if (this.enforce(subject, ...request)) return;
    const details = [...request, ...(typeof subject === 'object' ? describeUser(subject) : [])];
    throw new ArgoError('PERMISSION_DENIED', `permission denied: ${details.join(', ')}`);
  }

  /** Like {@link enforce}, with a policy of a project in addition. */
  enforceWithProject(project: string, policy: string, subject: Subject, ...request: AccessRequest): boolean {
    return this.enforceWith(this.policies(project, policy), subject, ...request);
  }

  /** Decides with a set of policies that {@link policies} returned. */
  enforceWith(policies: PolicySet, subject: Subject, ...request: AccessRequest): boolean {
    if (!this.#isEnabled) return true;
    if (this.#defaultRole !== '' && policies.allows(this.#defaultRole, ...request)) return true;
    if (typeof subject === 'object' && this.#claimsEnforcer?.(subject, request)) return true;
    return policies.allows(typeof subject === 'string' ? subject : '', ...request);
  }

  /**
   * The policies in force for a project. A malformed policy of a project is logged and left out. Throws when the
   * built-in or the user policy is malformed.
   */
  policies(project = '', projectPolicy = ''): PolicySet {
    // Projects without a policy share the set that only has the general policies.
    const name = projectPolicy === '' ? '' : project;
    const known = this.#sets.get(name);
    if (known !== undefined && known.projectPolicy === projectPolicy) return known.set;
    const set = new PolicySet([...this.#basePolicies(), ...this.#projectPolicies(project, projectPolicy)]);
    this.#sets.set(name, { projectPolicy, set });
    return set;
  }

  #basePolicies(): CompiledPolicy[] {
    this.#base ??= [this.#compile(this.#builtinPolicy), this.#compile(this.#userPolicy)];
    return this.#base;
  }

  #projectPolicies(project: string, policy: string): CompiledPolicy[] {
    if (policy === '') return [];
    try {
      return [this.#compile(policy)];
    } catch {
      this.#logger.error(`Failed to load project '${project}' policy`);
      return [];
    }
  }

  #compile(policy: string): CompiledPolicy {
    try {
      return new CompiledPolicy(parsePolicy(policy), this.#matchMode, this.#logger);
    } catch (cause) {
      const message = `error creating casbin enforcer: ${errorMessage(cause)}`;
      throw new ArgoError('CONFIG_INVALID', message, { cause });
    }
  }

  #forget(): void {
    this.#base = undefined;
    this.#sets.clear();
  }

  #reload(): void {
    this.#forget();
    try {
      this.policies();
    } catch (cause) {
      throw new ArgoError('CONFIG_INVALID', `error loading RBAC policy: ${errorMessage(cause)}`, { cause });
    }
  }
}

function describeUser(claims: Claims): string[] {
  const details: string[] = [];
  const user = userIdentifier(claims);
  if (user !== '') details.push(`sub: ${user}`);
  const issuedAt = optionalNumberClaim(claims, 'iat');
  if (issuedAt !== undefined) details.push(`iat: ${localTime(issuedAt)}`);
  return details;
}

/** Seconds since 1970 as a time in the local zone, for example `2020-06-24T23:59:22+02:00`. */
function localTime(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return String(seconds);
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  if (offset === 0) return `${local}Z`;
  const minutes = Math.abs(offset);
  const twoDigits = (value: number): string => String(value).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;
}
