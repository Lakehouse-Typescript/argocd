/** The rules of the roles of a project: `p, proj:<project>:<role>, <resource>, <action>, <object>, <effect>`. */

/** What a rule can be about. */
export const POLICY_RESOURCES = [
  'applications',
  'applicationsets',
  'logs',
  'exec',
  'repositories',
  'clusters',
] as const;

/** The actions that people choose most. Others, such as `action/apps/Deployment/restart`, can be typed. */
export const POLICY_ACTIONS = [
  'get',
  'create',
  'update',
  'delete',
  'sync',
  'override',
  'action/*',
  '*',
] as const;

/** One rule, without the role that it belongs to. */
export interface Policy {
  readonly resource: string;
  readonly action: string;
  readonly object: string;
  readonly effect: string;
}

/** Reads a rule. Undefined when it is not one of a role, so that it can be shown as it is. */
export function parsePolicy(text: string): Policy | undefined {
  const [type, subject, resource, action, object, effect, ...rest] = text
    .split(',')
    .map((field) => field.trim());
  if (type !== 'p' || !subject || effect === undefined || rest.length > 0) return undefined;
  return { resource: resource ?? '', action: action ?? '', object: object ?? '', effect };
}

/** Writes a rule for a role. */
export const formatPolicy = (project: string, role: string, policy: Policy): string =>
  ['p', `proj:${project}:${role}`, policy.resource, policy.action, policy.object, policy.effect].join(', ');

/** What a new rule allows: to see the applications of the project. */
export const newPolicy = (project: string): Policy => ({
  resource: 'applications',
  action: 'get',
  object: `${project}/*`,
  effect: 'allow',
});
