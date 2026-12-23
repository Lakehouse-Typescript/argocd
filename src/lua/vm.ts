/**
 * Argo CD's use of Lua: health checks, resource actions and their discovery. A port of `util/lua/lua.go` and
 * `util/lua/impacted_resource.go`.
 */

import { compileGlob, type Glob } from '../glob/glob.ts';
import { isObject, type JsonObject, own, setOwn, sortedKeys, stringifyJson } from '../json/index.ts';
import { gvkOf } from '../kube/types.ts';
import { builtinHealthScript, builtinScripts } from './builtin-scripts.ts';
import { toLua } from './convert.ts';
import { type LuaOptions, luaFailed, resultToJson, runScript } from './engine.ts';
import { LuaTable, type LuaValue, toLuaString, typeName } from './value.ts';

/** Customization of one kind of resource; the part of Argo CD's `ResourceOverride` that concerns Lua. */
export interface ResourceOverride {
  /** Script that computes the health of the resource. */
  healthLua?: string | undefined;
  /** Gives the health script all standard libraries instead of only the basic ones. */
  useOpenLibs?: boolean | undefined;
  actions?: ResourceActions | undefined;
}

/**
 * Custom actions. The property names are those of the YAML text in `resource.customizations.actions.<group_kind>`,
 * so the parsed text can be passed as it is.
 */
export interface ResourceActions {
  /** Script that lists the actions available for a resource. */
  'discovery.lua'?: string | undefined;
  definitions?: { name: string; 'action.lua': string }[] | undefined;
  /** Offers the built-in actions of the kind in addition. */
  mergeBuiltinActions?: boolean | undefined;
}

/** Overrides by `group/Kind`, or `Kind` for the core group. For health checks a key may be a glob pattern. */
export type ResourceOverrides = Readonly<Record<string, ResourceOverride>>;

/** Options of one script execution, with a choice of the libraries. */
export interface ScriptOptions extends LuaOptions {
  /** Opens all standard libraries. By default only the basic functions, `table` and a safe `os` exist. */
  useOpenLibs?: boolean;
}

export type LuaHealthStatusCode =
  'Unknown' | 'Progressing' | 'Suspended' | 'Healthy' | 'Degraded' | 'Missing';

/** Health of a resource as computed by a script. */
export interface LuaHealthStatus {
  /** Empty if the script returned no usable table, as in the original. */
  status: LuaHealthStatusCode | '';
  message: string;
  /** Tells what a resource that is being deleted waits for. */
  deletionMessage?: string;
}

/** A script together with the libraries it may use. */
export interface HealthScript {
  /** Empty if there is no script for the resource. */
  script: string;
  useOpenLibs: boolean;
}

/** An action that a user can run on a resource. */
export interface ResourceAction {
  name: string;
  params?: { name?: string }[];
  disabled?: boolean;
  iconClass?: string;
  displayName?: string;
}

export interface ResourceActionDefinition {
  name: string;
  actionLua: string;
}

/** A resource that an action wants to have created or patched. */
export interface ImpactedResource {
  /** Empty if the script named no operation. */
  operation: 'create' | 'patch' | '';
  resource: JsonObject;
}

const HEALTH_CODES = new Set<unknown>([
  'Unknown',
  'Progressing',
  'Suspended',
  'Healthy',
  'Degraded',
  'Missing',
]);

/** The key under which overrides and built-in scripts for an object are found: `group/Kind`, or `Kind`. */
export function overrideKey(object: JsonObject): string {
  const { group, kind } = gvkOf(object);
  return group === '' ? kind : `${group}/${kind}`;
}

// --- finding scripts ---------------------------------------------------------------------------------------

/**
 * Finds the health script for an object: the override for its kind, the first override with a matching wildcard, or the
 * built-in script.
 */
export function getHealthScript(object: JsonObject, overrides: ResourceOverrides = {}): HealthScript {
  const key = overrideKey(object);
  const exact = own(overrides, key) as ResourceOverride | undefined;
  if (exact?.healthLua) {
    return { script: exact.healthLua, useOpenLibs: exact.useOpenLibs ?? false };
  }
  for (const [pattern, override] of Object.entries(overrides)) {
    if (override.healthLua && globFor(pattern).matches(key)) {
      return { script: override.healthLua, useOpenLibs: override.useOpenLibs ?? false };
    }
  }
  const script = builtinHealthScript(key);
  return script === undefined ? { script: '', useOpenLibs: false } : { script, useOpenLibs: true };
}

const GLOB_CACHE_SIZE = 1000;
const globs = new Map<string, Glob>();
const NO_MATCH: Glob = { matches: () => false };

/** Compiles the pattern of an override key. An invalid pattern matches nothing. */
function globFor(pattern: string): Glob {
  let glob = globs.get(pattern);
  if (glob === undefined) {
    try {
      glob = compileGlob(pattern);
    } catch {
      glob = NO_MATCH;
    }
    if (globs.size >= GLOB_CACHE_SIZE) {
      globs.clear();
    }
    globs.set(pattern, glob);
  }
  return glob;
}

/** Finds the scripts that list the actions for an object. */
export function getResourceActionDiscovery(object: JsonObject, overrides: ResourceOverrides = {}): string[] {
  const key = overrideKey(object);
  const actions = (own(overrides, key) as ResourceOverride | undefined)?.actions;
  const scripts: string[] = [];
  if (actions !== undefined) {
    scripts.push(actions['discovery.lua'] ?? '');
    if (!actions.mergeBuiltinActions) {
      return scripts;
    }
  }
  const builtin = builtinScripts(key)?.discovery;
  return builtin === undefined ? scripts : [...scripts, builtin];
}

/** Finds an action by name: in the override for the kind, or among the built-in ones. */
export function getResourceAction(
  object: JsonObject,
  name: string,
  overrides: ResourceOverrides = {},
): ResourceActionDefinition {
  const key = overrideKey(object);
  const definitions = (own(overrides, key) as ResourceOverride | undefined)?.actions?.definitions;
  const custom = definitions?.find((definition) => definition.name === name);
  if (custom !== undefined) {
    return { name, actionLua: custom['action.lua'] ?? '' };
  }
  const script = own(builtinScripts(key)?.actions, name);
  if (typeof script !== 'string') {
    throw luaFailed('built-in script does not exist');
  }
  return { name, actionLua: script };
}

// --- running scripts ---------------------------------------------------------------------------------------

function run(
  object: JsonObject,
  script: string,
  options: ScriptOptions,
  parameters: Readonly<Record<string, string>> = {},
): LuaValue {
  const actionParams = new LuaTable();
  for (const [name, value] of Object.entries(parameters)) {
    actionParams.setString(toLuaString(name), toLuaString(value));
  }
  const globals: [string, LuaValue][] = [
    ['actionParams', actionParams],
    ['obj', toLua(object)],
  ];
  return runScript(script, globals, options.useOpenLibs ?? false, options).at(-1);
}

function wrongReturnType(value: LuaValue): Error {
  return luaFailed(`expect table output from Lua script, not ${typeName(value)}`);
}

/**
 * Computes the health of an object with a script. Returns null if the script returns nothing. Throws an ArgoError
 * with the code `LUA_FAILED` if the script fails, exceeds a limit or returns something other than a table.
 */
export function executeHealthLua(
  object: JsonObject,
  script: string,
  options: ScriptOptions = {},
): LuaHealthStatus | null {
  const value = run(object, script, options);
  if (value === undefined) {
    return null;
  }
  if (!(value instanceof LuaTable)) {
    throw wrongReturnType(value);
  }
  const fields = structFields(resultToJson(value, options), ['status', 'message', 'deletionMessage']);
  if (fields === undefined || !Object.values(fields).every((field) => typeof field === 'string')) {
    return { status: '', message: '' };
  }
  const { status = '', message = '', deletionMessage = '' } = fields as Record<string, string>;
  if (!HEALTH_CODES.has(status)) {
    return { status: 'Unknown', message: 'Lua returned an invalid health status' };
  }
  const health: LuaHealthStatus = { status: status as LuaHealthStatusCode, message };
  if (deletionMessage !== '') {
    health.deletionMessage = deletionMessage;
  }
  return health;
}

/**
 * Computes the health of an object with the script that {@link getHealthScript} finds. Returns null if there is no
 * script or if it returns nothing. Throws an ArgoError with the code `LUA_FAILED` if the script fails.
 */
export function getResourceHealth(
  object: JsonObject,
  overrides: ResourceOverrides = {},
  options: LuaOptions = {},
): LuaHealthStatus | null {
  const { script, useOpenLibs } = getHealthScript(object, overrides);
  return script === '' ? null : executeHealthLua(object, script, { ...options, useOpenLibs });
}

/**
 * Picks fields the way Go fills a struct from JSON: names match regardless of case, and of several matching names the
 * last one in sorted order wins. Returns undefined if the value is no object.
 */
function structFields(value: unknown, names: readonly string[]): Record<string, unknown> | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const fields: Record<string, unknown> = {};
  for (const key of sortedKeys(value)) {
    const name = names.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    if (name !== undefined) {
      fields[name] = value[key];
    }
  }
  return fields;
}

/**
 * Runs an action. The script returns either the changed object or a list of objects to create or patch. Throws an
 * ArgoError with the code `LUA_FAILED` if the script fails, exceeds a limit or returns something else.
 */
export function executeResourceAction(
  object: JsonObject,
  script: string,
  parameters: Readonly<Record<string, string>> = {},
  options: ScriptOptions = {},
): ImpactedResource[] {
  const value = run(object, script, options, parameters);
  if (!(value instanceof LuaTable)) {
    throw wrongReturnType(value);
  }
  const output = resultToJson(value, options);
  const impacted = Array.isArray(output)
    ? output.map(toImpactedResource)
    : [{ operation: 'patch' as const, resource: checkKind(output as JsonObject) }];
  for (const { operation, resource } of impacted) {
    if (operation === 'patch') {
      repairObject(resource, object);
    }
  }
  return impacted;
}

function toImpactedResource(value: unknown, index: number): ImpactedResource {
  const fields = structFields(value, ['operation', 'resource']);
  if (fields === undefined) {
    throw luaFailed(`json: cannot unmarshal ${jsonType(value)} into .${index} of type lua.ImpactedResource`);
  }
  const { operation = '', resource } = fields;
  if ('operation' in fields && operation !== 'create' && operation !== 'patch') {
    throw luaFailed(`unsupported operation: ${stringifyJson(operation)}`);
  }
  if (resource === undefined) {
    throw luaFailed('the action returned an operation without a resource');
  }
  if (!isObject(resource)) {
    throw luaFailed(
      `json: cannot unmarshal ${jsonType(resource)} into Go value of type map[string]interface {}`,
    );
  }
  return { operation: operation as ImpactedResource['operation'], resource: checkKind(resource) };
}

function checkKind(resource: JsonObject): JsonObject {
  if (typeof resource.kind !== 'string' || resource.kind === '') {
    throw luaFailed(`Object 'Kind' is missing in '${stringifyJson(resource)}'`);
  }
  return resource;
}

/** Name of a JSON type in the errors of Go's JSON decoder. */
function jsonType(value: unknown): string {
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value === 'boolean' ? 'bool' : typeof value === 'bigint' ? 'number' : typeof value;
}

/**
 * Lua cannot tell an empty object from an empty array, so empty objects come back as arrays. Turns them into objects
 * again where the original resource has an object. Changes the script's result in place.
 */
function repairObject(result: JsonObject, original: JsonObject): void {
  for (const key of Object.keys(result)) {
    const value = result[key];
    const before = own(original, key);
    if (Array.isArray(value) && value.length === 0 && isObject(before)) {
      setOwn(result, key, {});
    } else {
      repairValue(value, before);
    }
  }
}

/** Array items are only searched, not repaired: an empty object directly in an array stays an array, as in Argo CD. */
function repairValue(value: unknown, original: unknown): void {
  if (Array.isArray(value)) {
    if (Array.isArray(original)) {
      for (let i = 0; i < Math.min(value.length, original.length); i++) {
        repairValue(value[i], original[i]);
      }
    }
  } else if (isObject(value) && isObject(original)) {
    repairObject(value, original);
  }
}

/**
 * Lists the actions for an object with the scripts of {@link getResourceActionDiscovery}. If several scripts name the
 * same action, the first one wins. Throws an ArgoError with the code `LUA_FAILED`.
 */
export function executeResourceActionDiscovery(
  object: JsonObject,
  scripts: readonly string[],
  options: ScriptOptions = {},
): ResourceAction[] {
  if (scripts.length === 0) {
    throw luaFailed('no action discovery script provided');
  }
  const actions = new Map<string, ResourceAction>();
  for (const script of scripts) {
    const value = run(object, script, options);
    if (!(value instanceof LuaTable)) {
      throw wrongReturnType(value);
    }
    let output: unknown;
    try {
      output = resultToJson(value, options);
    } catch (error) {
      throw luaFailed(`error in converting to lua table: ${(error as Error).message}`);
    }
    if (Array.isArray(output)) {
      if (output.length === 0) {
        continue;
      }
      throw luaFailed(
        'error unmarshaling action table: json: cannot unmarshal array into Go value of type map[string]interface {}',
      );
    }
    for (const [name, fields] of Object.entries(output as JsonObject)) {
      if (!actions.has(name)) {
        actions.set(name, toResourceAction(name, fields));
      }
    }
  }
  return [...actions.values()];
}

const ACTION_FIELDS = {
  name: 'string',
  params: 'array',
  disabled: 'bool',
  iconClass: 'string',
  displayName: 'string',
};

/** Builds an action from the table that a discovery script returned for it. */
function toResourceAction(name: string, value: unknown): ResourceAction {
  if (Array.isArray(value)) {
    return { name };
  }
  const fields = structFields(value, Object.keys(ACTION_FIELDS));
  if (fields === undefined) {
    throw badAction(
      `json: cannot unmarshal ${jsonType(value)} into Go value of type v1alpha1.ResourceAction`,
    );
  }
  for (const [field, type] of Object.entries(ACTION_FIELDS)) {
    if (field in fields && jsonType(fields[field]) !== type) {
      throw badField(fields[field], field, type === 'array' ? '[]v1alpha1.ResourceActionParam' : type);
    }
  }
  const { params = [], disabled, iconClass, displayName } = fields;
  const action: ResourceAction = { name: (fields.name as string | undefined) ?? name };
  if ((params as unknown[]).length > 0) {
    action.params = (params as unknown[]).map(toActionParameter);
  }
  if (disabled) {
    action.disabled = true;
  }
  if (iconClass) {
    action.iconClass = iconClass as string;
  }
  if (displayName) {
    action.displayName = displayName as string;
  }
  return action;
}

function toActionParameter(value: unknown, index: number): { name?: string } {
  const fields = structFields(value, ['name']);
  if (fields === undefined) {
    throw badAction(
      `json: cannot unmarshal ${jsonType(value)} into ResourceAction.params.${index} of type v1alpha1.ResourceActionParam`,
    );
  }
  if ('name' in fields && typeof fields.name !== 'string') {
    throw badField(fields.name, `params.${index}.name`, 'string');
  }
  return fields.name ? { name: fields.name as string } : {};
}

function badField(value: unknown, field: string, type: string): Error {
  return badAction(
    `json: cannot unmarshal ${jsonType(value)} into Go struct field ResourceAction.${field} of type ${type}`,
  );
}

function badAction(reason: string): Error {
  return luaFailed(`error unmarshaling resource action: ${reason}`);
}
