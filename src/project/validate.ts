/** Checks a project before it is stored. */
import type {
  ApplicationDestination,
  ApplicationDestinationServiceAccount,
  AppProject,
  InlineSyncWindow,
  ProjectRole,
} from '../api/types.ts';
import { compileGlob } from '../glob/index.ts';
import { isSpace, toRunes, trimSet, trimSpace } from '../gotemplate/text.ts';
import { type Logger, silentLogger } from '../log.ts';
import { PROJECT_SCOPED_RESOURCES } from '../rbac/index.ts';
import { StatusError } from '../settings/status-error.ts';
import { identityHash, validateWindow, windowIdentity } from './sync-windows.ts';

const invalid = (message: string): StatusError => new StatusError('InvalidArgument', message);
const alreadyExists = (message: string): StatusError => new StatusError('AlreadyExists', message);

/** Denies everything, which only makes sense together with an entry that allows something. */
const DENY_ALL = '!*';

/** Remembers `key` and throws `error` when it was there before. */
function addUnique(seen: Set<string>, key: string, error: () => StatusError): void {
  if (seen.has(key)) throw error();
  seen.add(key);
}

function validateDestinations(destinations: readonly ApplicationDestination[]): void {
  const seen = new Set<string>();
  for (const { name = '', server = '', namespace = '' } of destinations) {
    if (name === DENY_ALL) throw invalid(`name has an invalid format, '${DENY_ALL}'`);
    if (server === DENY_ALL) throw invalid(`server has an invalid format, '${DENY_ALL}'`);
    if (namespace === DENY_ALL) throw invalid(`namespace has an invalid format, '${DENY_ALL}'`);
    const key = `${server || name}/${namespace}`;
    addUnique(seen, key, () => invalid(`destination '${key}' already added`));
  }
}

function validateSources(project: AppProject): void {
  const namespaces = new Set<string>();
  for (const namespace of project.spec.sourceNamespaces ?? [])
    addUnique(namespaces, namespace, () => invalid(`source namespace '${namespace}' already added`));
  const repositories = new Set<string>();
  for (const url of project.spec.sourceRepos ?? []) {
    if (url === DENY_ALL) throw invalid(`source repository has an invalid format, '${DENY_ALL}'`);
    addUnique(repositories, url, () => invalid(`source repository '${url}' already added`));
  }
}

const VALID_ACTIONS = new Set(['get', 'create', 'update', 'delete', 'sync', 'override', 'rollback', '*']);

/** Actions with details are found anywhere in the text, as in the original. */
const isValidAction = (action: string): boolean =>
  VALID_ACTIONS.has(action) || ['action/', 'update/', 'delete/'].some((prefix) => action.includes(prefix));

const isValidObject = (projectName: string, object: string): boolean =>
  object.startsWith(projectName) && /^(?:\/[*\w.-]+)?\/[*\w.-]+$/.test(object.slice(projectName.length));

/** Checks one policy line of a role: it may only be about the role itself and its project. */
export function validateRolePolicy(projectName: string, roleName: string, policy: string): void {
  const fail = (reason: string): never => {
    throw invalid(`invalid policy rule '${policy}': ${reason}`);
  };
  const parts = policy.split(',').map((part) => trimSet(part, ' '));
  const [type, subject = '', resource = '', action = '', object = '', effect = ''] = parts;
  if (parts.length !== 6 || type !== 'p') fail(`must be of the form: 'p, sub, res, act, obj, eft'`);
  const expected = `proj:${projectName}:${roleName}`;
  if (subject !== expected) fail(`policy subject must be: '${expected}', not '${subject}'`);
  if (!PROJECT_SCOPED_RESOURCES.has(resource)) {
    fail(
      `project resource must be: 'applications', 'applicationsets', 'repositories', 'exec', 'logs' or 'clusters', not '${resource}'`,
    );
  }
  if (!isValidAction(action)) fail(`invalid action '${action}'`);
  if (!isValidObject(projectName, object)) {
    fail(
      `object must be of form '${projectName}/*', '${projectName}[/<NAMESPACE>]/<APPNAME>' or '${projectName}/<APPNAME>', not '${object}'`,
    );
  }
  if (effect !== 'allow' && effect !== 'deny') fail(`effect must be: 'allow' or 'deny'`);
}

/** Checks the name of a role. */
export function validateRoleName(name: string): void {
  if (!/^[a-zA-Z0-9](?:[-_a-zA-Z0-9]*[a-zA-Z0-9])?$/.test(name)) {
    throw invalid(
      `invalid role name '${name}'. Must consist of alphanumeric characters, '-' or '_', and must start and end with an alphanumeric character`,
    );
  }
}

/** Checks the name of a group. Names with a comma must be quoted, because groups become part of CSV policies. */
export function validateGroupName(group: string): void {
  let name = trimSpace(group);
  if (name.length > 1 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1);
  else if (name.includes(',')) throw invalid(`group '${name}' must be quoted`);
  if (name === '') throw invalid(`group '${name}' is empty`);
  if (/["\n\r\t]/.test(name)) throw invalid(`group '${name}' contains invalid characters`);
  const runes = toRunes(group);
  const [first = 0] = runes;
  if (runes.length < 2) return;
  if (isSpace(first)) throw invalid(`group '${name}' contains a leading space`);
  if (isSpace(runes.at(-1) ?? 0)) throw invalid(`group '${name}' contains a trailing space`);
}

function validateRoles(projectName: string, roles: readonly ProjectRole[]): void {
  const names = new Set<string>();
  for (const role of roles) {
    const { name } = role;
    addUnique(names, name, () => alreadyExists(`role '${name}' already exists`));
    validateRoleName(name);
    const policies = new Set<string>();
    for (const policy of role.policies ?? []) {
      addUnique(policies, policy, () =>
        alreadyExists(`policy '${policy}' already exists for role '${name}'`),
      );
      validateRolePolicy(projectName, name, policy);
    }
    const groups = new Set<string>();
    for (const group of role.groups ?? []) {
      addUnique(groups, group, () => alreadyExists(`group '${group}' already exists for role '${name}'`));
      validateGroupName(group);
    }
  }
}

function validateWindows(windows: readonly InlineSyncWindow[], logger: Logger): InlineSyncWindow[] {
  const seen = new Set<string>();
  return windows.map((window) => {
    if (window === null) return window; // Kubernetes refuses it later on, with a better message.
    const { kind = '', schedule = '', duration = '' } = window;
    const identity = windowIdentity(window);
    addUnique(seen, identity, () =>
      alreadyExists(
        `sync window with kind '${kind}', schedule '${schedule}', and duration '${duration}' already exists (hash=${identityHash(identity)}, duplicate detected)`,
      ),
    );
    const validated = validateWindow(window, logger);
    if (![window.applications, window.namespaces, window.clusters].some((list) => list && list.length > 0)) {
      throw new StatusError(
        'OutOfRange',
        `window '${kind}':'${schedule}':'${duration}' requires one of application, cluster or namespace`,
      );
    }
    return validated;
  });
}

/** Whether a text can be the `defaultServiceAccount` of a destination: not blank and without pattern characters. */
export const isValidServiceAccount = (account: string): boolean =>
  trimSet(account, ' ') !== '' && !/[!*[\]{}\\/]/.test(account);

function isGlob(pattern: string): boolean {
  try {
    compileGlob(pattern);
    return true;
  } catch {
    return false;
  }
}

function validateServiceAccounts(accounts: readonly ApplicationDestinationServiceAccount[]): void {
  const seen = new Set<string>();
  for (const { server = '', namespace = '', defaultServiceAccount: account = '' } of accounts) {
    if (server.includes('!')) throw invalid(`server has an invalid format, '${server}'`);
    if (namespace.includes('!')) throw invalid(`namespace has an invalid format, '${namespace}'`);
    if (!isValidServiceAccount(account))
      throw invalid(`defaultServiceAccount has an invalid format, '${account}'`);
    if (!isGlob(server)) throw invalid(`server has an invalid format, '${server}'`);
    if (!isGlob(namespace)) throw invalid(`namespace has an invalid format, '${namespace}'`);
    const key = `${server}/${namespace}`;
    addUnique(seen, key, () => invalid(`destinationServiceAccount '${key}' already added`));
  }
}

/**
 * Checks a project and returns it in the form to store: its sync windows get a valid time zone. Throws an error with
 * the code and the message of the original for the first problem.
 */
export function validateProject(project: AppProject, logger: Logger = silentLogger): AppProject {
  const { spec } = project;
  validateDestinations(spec.destinations ?? []);
  validateSources(project);
  validateRoles(project.metadata.name ?? '', spec.roles ?? []);
  const syncWindows = spec.syncWindows && validateWindows(spec.syncWindows, logger);
  validateServiceAccounts(spec.destinationServiceAccounts ?? []);
  return syncWindows ? { ...project, spec: { ...spec, syncWindows } } : project;
}
