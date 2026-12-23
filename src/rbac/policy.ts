/** Policies of Argo CD: lines that allow or deny an action, and lines that give a role to a user or group. */

import { RE2JS } from 're2js';
import { ArgoError, errorMessage } from '../errors.ts';
import { compileGlob } from '../glob/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { trimSpace } from '../gotemplate/text.ts';
import { sortedKeys } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { parseCsvLine } from './csv.ts';

/** How the resource, action and object of a policy line are compared with a request. */
export type MatchMode = 'glob' | 'regex';

/** A `p` line. */
export interface Permission {
  subject: string;
  resource: string;
  action: string;
  object: string;
  /** `allow` or `deny`; a line with any other effect does nothing. */
  effect: string;
}

/** A `g` line: `member` has all permissions of `role`. */
export interface RoleGrant {
  member: string;
  role: string;
}

/** The lines of a policy text. */
export interface Policy {
  permissions: Permission[];
  grants: RoleGrant[];
}

/** Line types of the policy language that have no meaning in Argo CD. */
const IGNORED_TYPES = ['r', 'e', 'm'];

/** Parses a policy text. Throws a `CONFIG_INVALID` error at the first line that is neither a policy nor a comment. */
export function parsePolicy(text: string): Policy {
  const policy: Policy = { permissions: [], grants: [] };
  for (const rawLine of text.split('\n')) {
    const line = trimSpace(rawLine);
    if (line !== '' && !line.startsWith('#')) addLine(policy, line);
  }
  return policy;
}

function addLine(policy: Policy, line: string): void {
  const [type = '', ...fields] = readFields(line);
  if (type === 'p' && fields.length === 5) {
    const [subject = '', resource = '', action = '', object = '', effect = ''] = fields;
    policy.permissions.push({ subject, resource, action, object, effect });
  } else if (type === 'g' && fields.length === 2) {
    const [member = '', role = ''] = fields;
    policy.grants.push({ member, role });
  } else if (!IGNORED_TYPES.includes(type)) {
    throw new ArgoError('CONFIG_INVALID', `error loading policy line: invalid RBAC policy: ${line}`);
  }
}

function readFields(line: string): string[] {
  try {
    return parseCsvLine(line);
  } catch (error) {
    const message = `error loading policy line: error parsing policy line ${quote(line)}: ${errorMessage(error)}`;
    throw new ArgoError('CONFIG_INVALID', message, { cause: error });
  }
}

/** Joins the policies of a config map: `policy.csv` first, then every other `policy.<name>.csv` in order. */
export function policyCsv(data: Readonly<Record<string, string>>): string {
  const extra = sortedKeys(data).filter(
    (key) => key.startsWith('policy.') && key.endsWith('.csv') && key !== 'policy.csv',
  );
  const main = Object.hasOwn(data, 'policy.csv') ? data['policy.csv'] : '';
  return [main, ...extra.map((key) => data[key])].join('\n');
}

/** Checks a policy text. Throws when it is malformed and warns about roles that are used but have no permissions. */
export function validatePolicy(text: string, logger: Logger = silentLogger): void {
  let policy: Policy;
  try {
    policy = parsePolicy(text);
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `policy syntax error: ${text}`, { cause: error });
  }
  const missing = rolesWithoutPermissions(policy);
  if (missing.length > 0) logger.warn(`user defined roles not found in policies: ${missing.join(',')}`);
}

/** The roles of `g` lines for which neither the role itself nor a role that it has got has a `p` line. */
export function rolesWithoutPermissions(policy: Policy): string[] {
  const graph = new RoleGraph([policy.grants]);
  const subjects = new Set(policy.permissions.map((permission) => permission.subject));
  const roles = new Set(policy.grants.map((grant) => grant.role));
  return [...roles].filter((role) => !graph.rolesOf(role).some((name) => subjects.has(name)));
}

/** Roles that are further away than this many `g` lines are not found. */
const MAX_ROLE_DISTANCE = 10;

/** Finds the roles that a user has, directly or through other roles. */
export class RoleGraph {
  readonly #roles = new Map<string, string[]>();

  constructor(grants: Iterable<readonly RoleGrant[]>) {
    for (const list of grants) {
      for (const { member, role } of list) {
        const roles = this.#roles.get(member);
        if (roles === undefined) this.#roles.set(member, [role]);
        else roles.push(role);
      }
    }
  }

  /** The name itself and all roles that it has. */
  rolesOf(name: string): string[] {
    const found = new Set([name]);
    let level = [name];
    for (let distance = 0; distance < MAX_ROLE_DISTANCE && level.length > 0; distance++) {
      const next: string[] = [];
      for (const member of level) {
        for (const role of this.#roles.get(member) ?? []) {
          if (found.has(role)) continue;
          found.add(role);
          next.push(role);
        }
      }
      level = next;
    }
    return [...found];
  }
}

/** Tells whether a text matches; throws when the pattern is not a valid regular expression. */
export type Matcher = (text: string) => boolean;

/** Compiles one pattern of a policy line. A malformed glob matches nothing, like in the original. */
export function policyMatcher(pattern: string, mode: MatchMode, logger: Logger): Matcher {
  return mode === 'regex' ? regexMatcher(pattern) : globMatcher(pattern, logger);
}

function globMatcher(pattern: string, logger: Logger): Matcher {
  try {
    const glob = compileGlob(pattern);
    return (text) => glob.matches(text);
  } catch (error) {
    logger.warn(`failed to compile pattern ${pattern} due to error ${errorMessage(error)}`);
    return () => false;
  }
}

function regexMatcher(pattern: string): Matcher {
  try {
    const regex = RE2JS.compile(pattern);
    return (text) => regex.matcher(text).find();
  } catch (cause) {
    // The error only matters for a request that gets to this pattern.
    return () => {
      throw new ArgoError('CONFIG_INVALID', `error parsing regexp: ${errorMessage(cause)}`, { cause });
    };
  }
}
