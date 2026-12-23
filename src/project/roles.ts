/** Roles of a project: their groups, policies and tokens. */
import type { AppProject, JWTToken, JWTTokens, ProjectRole } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { trimSet } from '../gotemplate/text.ts';
import { equalJson, type JsonObject, own, setOwn } from '../json/index.ts';
import { StatusError } from '../settings/status-error.ts';

/** How a token is found: by its id or, for tokens from before there were ids, by the time it was issued. */
export interface TokenSelector {
  id?: string | undefined;
  /** Seconds since 1970. */
  issuedAt?: number | undefined;
}

const projectName = (project: AppProject): string => project.metadata.name ?? '';

/** The role with a name. Throws NOT_FOUND. */
export function getRoleByName(project: AppProject, name: string): ProjectRole {
  const role = (project.spec.roles ?? []).find((candidate) => candidate.name === name);
  if (role === undefined)
    throw new ArgoError('NOT_FOUND', `role '${name}' does not exist in project '${projectName(project)}'`);
  return role;
}

function findToken(tokens: readonly JWTToken[], { id, issuedAt }: TokenSelector): number {
  const index = id ? tokens.findIndex((token) => token.id === id) : -1;
  if (index !== -1 || issuedAt === undefined) return index;
  return tokens.findIndex((token) => token.iat === issuedAt);
}

function missingToken(project: AppProject, roleName: string, issuedAt = -1): ArgoError {
  return new ArgoError(
    'NOT_FOUND',
    `JWT token for role '${roleName}' issued at '${issuedAt}' does not exist in project '${projectName(project)}'`,
  );
}

const statusEntry = (project: AppProject, roleName: string): JWTTokens | undefined =>
  own(project.status?.jwtTokensByRole, roleName) as JWTTokens | undefined;

const tokensInStatus = (project: AppProject, roleName: string): readonly JWTToken[] =>
  statusEntry(project, roleName)?.items ?? [];

/** The token of a role as recorded in the status, which is what makes a token valid. Throws NOT_FOUND. */
export function getJwtToken(project: AppProject, roleName: string, selector: TokenSelector): JWTToken {
  const tokens = tokensInStatus(project, roleName);
  const token = tokens[findToken(tokens, selector)];
  if (token === undefined) throw missingToken(project, roleName, selector.issuedAt);
  return token;
}

/** The token of a role as recorded in the spec. Throws NOT_FOUND. */
export function getJwtTokenFromSpec(
  project: AppProject,
  roleName: string,
  selector: TokenSelector,
): JWTToken {
  const tokens = getRoleByName(project, roleName).jwtTokens ?? [];
  const token = tokens[findToken(tokens, selector)];
  if (token === undefined) throw missingToken(project, roleName, selector.issuedAt);
  return token;
}

/** Throws INVALID_ARGUMENT when a role already has a token with this id, and NOT_FOUND for an unknown role. */
export function validateJwtTokenId(project: AppProject, roleName: string, id: string): void {
  const role = getRoleByName(project, roleName);
  if (id !== '' && role.jwtTokens?.some((token) => token.id === id))
    throw new StatusError('InvalidArgument', `Token id '${id}' has been used. `);
}

function withRole(project: AppProject, changed: ProjectRole): AppProject {
  const roles = (project.spec.roles ?? []).map((role) => (role.name === changed.name ? changed : role));
  return { ...project, spec: { ...project.spec, roles } };
}

function withStatusTokens(project: AppProject, roleName: string, items: JWTToken[]): AppProject {
  const jwtTokensByRole: JsonObject = { ...project.status?.jwtTokensByRole };
  setOwn(jwtTokensByRole, roleName, { items });
  return { ...project, status: { ...project.status, jwtTokensByRole } } as AppProject;
}

/** The last token takes the place of the removed one. */
function withoutToken(tokens: readonly JWTToken[], index: number): JWTToken[] {
  const rest = tokens.slice(0, -1);
  const last = tokens.at(-1);
  return last === undefined || index === rest.length ? rest : rest.with(index, last);
}

/** Returns the project without a token, in both spec and status. Throws NOT_FOUND when neither has it. */
export function removeJwtToken(project: AppProject, roleName: string, selector: TokenSelector): AppProject {
  const role = getRoleByName(project, roleName);
  const inSpec = findToken(role.jwtTokens ?? [], selector);
  const inStatus = findToken(tokensInStatus(project, roleName), selector);
  if (inSpec === -1 && inStatus === -1) throw missingToken(project, roleName, selector.issuedAt);
  let result = project;
  if (inSpec !== -1)
    result = withRole(result, { ...role, jwtTokens: withoutToken(role.jwtTokens ?? [], inSpec) });
  if (inStatus !== -1)
    result = withStatusTokens(result, roleName, withoutToken(tokensInStatus(project, roleName), inStatus));
  return result;
}

/** Returns the project with a group added to a role; the same project when the role has it. */
export function addGroupToRole(project: AppProject, roleName: string, group: string): AppProject {
  const role = getRoleByName(project, roleName);
  const groups = role.groups ?? [];
  return groups.includes(group) ? project : withRole(project, { ...role, groups: [...groups, group] });
}

/** Returns the project with a group removed from a role; the same project when the role does not have it. */
export function removeGroupFromRole(project: AppProject, roleName: string, group: string): AppProject {
  const role = getRoleByName(project, roleName);
  const index = role.groups?.indexOf(group) ?? -1;
  if (role.groups === undefined || index === -1) return project;
  return withRole(project, { ...role, groups: role.groups.toSpliced(index, 1) });
}

/** One space after each comma, as the original stores policies. */
function normalizePolicy(policy: string): string {
  let normalized = '';
  for (const part of policy.split(',')) {
    normalized = normalized === '' ? part : `${normalized}, ${trimSet(part, ' ')}`;
  }
  return normalized;
}

/** Returns the project with the policies of its roles in the form in which the original stores them. */
export function normalizePolicies(project: AppProject): AppProject {
  if (!project.spec.roles) return project;
  const roles = project.spec.roles.map((role) =>
    role.policies ? { ...role, policies: role.policies.map(normalizePolicy) } : role,
  );
  return { ...project, spec: { ...project.spec, roles } };
}

const withId = (token: JWTToken): JWTToken => (token.id ? token : { ...token, id: String(token.iat) });
const newestFirst = (tokens: readonly JWTToken[]): JWTToken[] => tokens.toSorted((a, b) => b.iat - a.iat);

/** Compares with a stored list in any order. An empty list that is stored is not in the normal form. */
const isSameList = (tokens: readonly JWTToken[], stored: readonly JWTToken[] | undefined): boolean =>
  stored?.length !== 0 && equalJson(tokens, newestFirst(stored ?? []));

/** All tokens of both lists, newest first. For the same id the second list wins. */
function combineTokens(first: readonly JWTToken[], second: readonly JWTToken[]): JWTToken[] {
  const byId = new Map<string, JWTToken>();
  for (const token of [...first, ...second]) byId.set(token.id ?? '', token);
  return newestFirst([...byId.values()]);
}

/**
 * Gives every token an id and makes spec and status of a project hold the same tokens. `isChanged` tells whether the
 * project has to be stored again.
 */
export function normalizeJwtTokens(project: AppProject): { project: AppProject; isChanged: boolean } {
  let isChanged = false;
  const roles = project.spec.roles ?? [];
  const jwtTokensByRole: JsonObject = {};
  const syncedRoles = roles.map((role) => {
    const inSpec = role.jwtTokens?.map(withId);
    const inStatus = tokensInStatus(project, role.name).map(withId);
    const tokens = combineTokens(inStatus, inSpec ?? []);
    if (!isSameList(tokens, role.jwtTokens) || !isSameList(tokens, statusEntry(project, role.name)?.items))
      isChanged = true;
    setOwn(jwtTokensByRole, role.name, tokens.length > 0 ? { items: tokens } : {});
    const { jwtTokens: _old, ...rest } = role;
    return tokens.length > 0 ? { ...rest, jwtTokens: tokens } : rest;
  });
  const known = new Set(roles.map(({ name }) => name));
  if (Object.keys(project.status?.jwtTokensByRole ?? {}).some((name) => !known.has(name))) isChanged = true;
  if (roles.length === 0 && project.status?.jwtTokensByRole === undefined) return { project, isChanged };
  return {
    project: {
      ...project,
      spec: { ...project.spec, ...(project.spec.roles && { roles: syncedRoles }) },
      status: { ...project.status, jwtTokensByRole },
    } as AppProject,
    isChanged,
  };
}
