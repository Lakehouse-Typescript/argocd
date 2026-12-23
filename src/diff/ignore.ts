/** Fields that a comparison leaves out: `ignoreDifferences` of applications, settings and annotations. */
import type { ResourceIgnoreDifferences, ResourceOverride } from '../api/types.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { matchGlob } from '../glob/index.ts';
import { compileJq, type JqProgram } from '../jq/index.ts';
import { cloneJson, getArray, getString, isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { unescapePointerToken } from '../json/patch.ts';
import { decodeFieldType, isFieldType } from '../kube/typed.ts';
import { annotationOf, gvkOf, nameOf, namespaceOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { parseYaml } from '../yaml/index.ts';

/** Annotation of a manifest that lists fields to ignore, as YAML with a `jsonPointers` list. */
export const IGNORE_DIFFERENCES_ANNOTATION = 'argocd.argoproj.io/ignore-differences';

/** Resource customizations of the settings by `group/kind`, or `kind` for the core group. */
export type ResourceOverrides = ReadonlyMap<string, ResourceOverride>;

/** Options of {@link createNormalizer}. */
export interface NormalizerOptions {
  /** Longest run of one jq expression. Default 1 second. */
  jqTimeoutMs?: number;
  /** Log when the rules leave no valid object and return what is left, instead of throwing. */
  lenient?: boolean;
  logger?: Logger;
}

/**
 * Removes ignored fields from an object and writes known fields of custom resources in their canonical form. Changes
 * its argument or returns another object; throws INVALID_ARGUMENT when the rules leave no valid object.
 */
export type Normalizer = (object: JsonObject) => JsonObject;

type Rule = { group: string; kind: string; name: string; namespace: string; apply: Normalizer };
type KnownField = { path: string[]; type: string };

const ROLLOUT_FIELDS: KnownField[] = [{ path: ['spec', 'template', 'spec'], type: 'core/v1/PodSpec' }];

/** Combines the ignore rules of an application with those of the settings. Throws when a jq expression is invalid. */
export function createNormalizer(
  ignores: readonly ResourceIgnoreDifferences[],
  overrides: ResourceOverrides,
  options: NormalizerOptions = {},
): Normalizer {
  const { jqTimeoutMs = 1000, lenient = false, logger = silentLogger } = options;
  const fromSettings = [...overrides].map(([key, override]) => ({
    ...groupKindOf(key),
    jsonPointers: override.IgnoreDifferences?.jsonPointers ?? [],
    jqPathExpressions: override.IgnoreDifferences?.jqPathExpressions ?? [],
  }));
  const rules = [...ignores, ...fromSettings].flatMap((ignore) => rulesOf(ignore, jqTimeoutMs));
  const knownFields = knownFieldsOf(overrides, logger);

  return (object) => {
    let result = object;
    const matching = rules.filter((rule) => matches(rule, object));
    const context = { ...gvkOf(object), name: nameOf(object), namespace: namespaceOf(object) };
    for (const rule of matching) {
      try {
        result = rule.apply(result);
      } catch (error) {
        if (!isArgoError(error)) throw error;
        if (error.code !== 'NOT_FOUND')
          logger.debug(`Failed to apply normalization patch: ${error.message}`, context);
      }
    }
    try {
      if (matching.length > 0 && getString(result, 'kind') === '')
        throw new ArgoError('INVALID_ARGUMENT', "Object 'Kind' is missing after removing the ignored fields");
      for (const { path, type } of knownFields.get(groupKindText(result)) ?? [])
        decodeField(result, path, type);
    } catch (error) {
      if (!lenient || !isArgoError(error)) throw error;
      logger.error(`Failed to normalize: ${error.message}`, context);
    }
    return result;
  };
}

function groupKindText(object: unknown): string {
  const { group, kind } = gvkOf(object);
  return `${group}/${kind}`;
}

function matches(rule: Omit<Rule, 'apply'>, object: unknown): boolean {
  const { group, kind } = gvkOf(object);
  return (
    matchGlob(rule.group, group) &&
    matchGlob(rule.kind, kind) &&
    (rule.name === '' || rule.name === nameOf(object)) &&
    (rule.namespace === '' || rule.namespace === namespaceOf(object))
  );
}

const ruleTarget = ({ group = '', kind, name = '', namespace = '' }: ResourceIgnoreDifferences) => ({
  group,
  kind,
  name,
  namespace,
});

function rulesOf(ignore: ResourceIgnoreDifferences, timeoutMs: number): Rule[] {
  const target = ruleTarget(ignore);
  return [
    ...(ignore.jsonPointers ?? []).map((pointer) => ({ ...target, apply: pointerRemoval(pointer) })),
    ...(ignore.jqPathExpressions ?? []).map((path) => ({ ...target, apply: jqRemoval(path, timeoutMs) })),
  ];
}

function groupKindOf(key: string): { group: string; kind: string } {
  const parts = key.split('/');
  if (parts.length > 2) return { group: '', kind: '' };
  return { group: parts.length === 2 ? parts[0]! : '', kind: parts.at(-1)! };
}

// ---------------------------------------------------------------------------------------------------------------
// Removing fields

/** Like a `remove` operation of a JSON patch, with the leniency of Go's json-patch: indexes may be negative. */
function pointerRemoval(pointer: string): Normalizer {
  const tokens = pointer.split('/').slice(1).map(unescapePointerToken);
  const last = tokens.pop();
  return (object) => {
    let parent: unknown = object;
    for (const token of tokens)
      parent = Array.isArray(parent) ? parent[indexIn(parent, token)] : own(parent, token);
    if (last === undefined) throw nothingToRemove();
    if (Array.isArray(parent)) parent.splice(indexIn(parent, last), 1);
    else if (isObject(parent) && Object.hasOwn(parent, last)) delete parent[last];
    else throw nothingToRemove();
    return object;
  };
}

const nothingToRemove = (): ArgoError => new ArgoError('NOT_FOUND', 'nothing to remove');

function indexIn(list: readonly unknown[], token: string): number {
  if (!/^[+-]?\d+$/.test(token)) throw new ArgoError('INVALID_ARGUMENT', `"${token}" is not an index`);
  const index = Number(token) < 0 ? Number(token) + list.length : Number(token);
  if (index < 0 || index >= list.length) throw nothingToRemove();
  return index;
}

const programs = new Map<string, JqProgram>();
const MAX_PROGRAMS = 1000;

/** Applications share most of their expressions with the settings, and each is compiled for every comparison. */
function compileCached(expression: string): JqProgram {
  let program = programs.get(expression);
  if (!program) {
    program = compileJq(expression);
    if (programs.size >= MAX_PROGRAMS) programs.clear();
    programs.set(expression, program);
  }
  return program;
}

function jqRemoval(path: string, timeoutMs: number): Normalizer {
  const program = compileCached(`del(${path})`);
  return (object) => {
    const outputs = program.run(object, { timeoutMs });
    const first = outputs.next();
    if (first.done) throw new ArgoError('INVALID_ARGUMENT', 'JQ patch did not return any data');
    if (!outputs.next().done) throw new ArgoError('INVALID_ARGUMENT', 'JQ patch returned multiple objects');
    // Later rules change the object in place, and outputs of jq may share parts.
    return cloneJson(first.value) as JsonObject;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Known types

function knownFieldsOf(overrides: ResourceOverrides, logger: Logger): Map<string, KnownField[]> {
  const result = new Map<string, KnownField[]>();
  for (const [key, override] of overrides) {
    const { group, kind } = groupKindOf(key);
    for (const { field = '', type = '' } of override.KnownTypeFields ?? []) {
      if (!isFieldType(type)) {
        logger.warn(`Failed to configure known field normalizer: type '${type}' is not supported`);
        continue;
      }
      const fields = result.get(`${group}/${kind}`) ?? [];
      result.set(`${group}/${kind}`, [...fields, { path: field.split('.'), type }]);
    }
  }
  if (!result.has('argoproj.io/Rollout')) result.set('argoproj.io/Rollout', ROLLOUT_FIELDS);
  return result;
}

/** Rewrites the field at a path; a list on the way stands for each of its objects. */
function decodeField(object: JsonObject, path: readonly string[], type: string): void {
  let parent = object;
  for (const [i, key] of path.entries()) {
    const value = own(parent, key);
    const rest = path.slice(i + 1);
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (!isObject(item)) return;
        if (rest.length === 0) value[index] = decodeFieldType(item, type);
        else decodeField(item, rest, type);
      });
      return;
    }
    if (rest.length === 0) {
      if (value !== undefined) setOwn(parent, key, decodeFieldType(value, type));
      return;
    }
    if (!isObject(value)) return;
    parent = value;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Other sources of rules

/** The rules that manifests bring along in their {@link IGNORE_DIFFERENCES_ANNOTATION}. */
export function annotatedIgnores(targets: Iterable<object | undefined>): ResourceIgnoreDifferences[] {
  const result: ResourceIgnoreDifferences[] = [];
  for (const target of targets) {
    const annotation = annotationOf(target, IGNORE_DIFFERENCES_ANNOTATION);
    if (!annotation) continue;
    const jsonPointers = pointersIn(annotation);
    if (jsonPointers.length === 0) continue;
    const { group, kind } = gvkOf(target);
    result.push({ group, kind, name: nameOf(target), namespace: namespaceOf(target), jsonPointers });
  }
  return result;
}

function pointersIn(annotation: string): string[] {
  try {
    const pointers = getArray(parseYaml(annotation), 'jsonPointers').map((pointer) => pointer ?? '');
    return pointers.every((pointer) => typeof pointer === 'string') ? pointers : [];
  } catch {
    return [];
  }
}

/** Managers whose changes to an object are not reported as differences. */
export function trustedManagers(
  object: object,
  ignores: readonly ResourceIgnoreDifferences[],
  overrides: ResourceOverrides,
): string[] {
  const { group, kind } = gvkOf(object);
  const managers = [
    ...[`${group}/${kind}`, '*/*'].flatMap(
      (key) => overrides.get(key)?.IgnoreDifferences?.managedFieldsManagers ?? [],
    ),
    ...ignores
      .filter((ignore) => matches(ruleTarget(ignore), object))
      .flatMap((ignore) => ignore.managedFieldsManagers ?? []),
  ];
  return [...new Set(managers)];
}
