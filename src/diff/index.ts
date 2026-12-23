/**
 * Compares a desired manifest with the live object, the way `gitops-engine/pkg/diff` does.
 *
 * The result is not a plain comparison: it predicts what the live object would look like after `kubectl apply` and
 * compares that prediction with the live object, so fields that the cluster added never count as drift.
 */
import { ArgoError, isArgoError } from '../errors.ts';
import {
  cloneJson,
  deletePath,
  equalJson,
  getObject,
  getPath,
  isObject,
  type JsonObject,
  own,
  parseJson,
  setOwn,
  setPath,
  stringifyJson,
} from '../json/index.ts';
import { applyMergePatch, createThreeWayMergePatch } from '../json/patch.ts';
import {
  applyStrategicPatch,
  createThreeWayStrategicPatch,
  createTwoWayStrategicPatch,
} from '../kube/strategic-merge.ts';
import {
  canonicalize,
  decodeStruct,
  type StructSchema,
  structForKind,
  structForObject,
  withDefaults,
} from '../kube/typed.ts';
import { annotationOf, gvkOf } from '../kube/types.ts';

/** Annotation in which `kubectl apply` keeps the last applied manifest. */
export const LAST_APPLIED_ANNOTATION = 'kubectl.kubernetes.io/last-applied-configuration';

/** Outcome of comparing one resource. */
export interface DiffResult {
  /** True when applying the desired manifest would change the live object. */
  modified: boolean;
  /** The live object after normalization, `null` when it does not exist. */
  normalizedLive: JsonObject | null;
  /** The live object as it would be after a sync, `null` when the resource is not in the desired state. */
  predictedLive: JsonObject | null;
}

/** Options of {@link diffResource}. */
export interface DiffOptions {
  /** Prepares an object for the comparison, for example by removing ignored fields. It may change its argument. */
  normalize?: (object: JsonObject) => JsonObject;
  /** Ignore the rules of ClusterRoles that have an `aggregationRule`; the cluster fills them in. */
  ignoreAggregatedRoles?: boolean;
}

/** Compares the desired manifest with the live object. At least one of them must be given. */
export function diffResource(
  desired: JsonObject | null | undefined,
  live: JsonObject | null | undefined,
  options: DiffOptions = {},
): DiffResult {
  const target = desired ? normalizeResource(cloneJson(canonicalize(desired)), options) : undefined;
  const actual = live ? normalizeResource(cloneJson(canonicalize(live)), options) : undefined;
  if (!desired || !live) return { ...createOrDeleteResult(target, actual), modified: Boolean(desired) };
  if (!isObject(target) || !isObject(actual))
    throw new ArgoError('INVALID_ARGUMENT', 'the ignore rules leave nothing to compare');
  const lastApplied = lastAppliedConfiguration(actual);
  if (lastApplied) {
    const original = normalizeResource(lastApplied, options);
    const threeWay = unlessInvalid(() => threeWayDiff(original, target, actual, true));
    if (threeWay) return threeWay;
  }
  // The original reports an error when this fails too, for example for a field that is newer than its type schema.
  return (
    unlessInvalid(() => threeWayDiff(target, target, actual, true)) ??
    threeWayDiff(target, target, actual, false)
  );
}

function unlessInvalid<T>(compute: () => T): T | undefined {
  try {
    return compute();
  } catch (error) {
    if (isArgoError(error, 'INVALID_ARGUMENT')) return undefined;
    throw error;
  }
}

/** The result for a resource that exists on one side only. */
export function createOrDeleteResult(
  target: JsonObject | null | undefined,
  live: JsonObject | null | undefined,
): DiffResult {
  if (live) return { modified: false, normalizedLive: live, predictedLive: null };
  return {
    modified: target !== null && target !== undefined,
    normalizedLive: null,
    predictedLive: target ?? null,
  };
}

/** The manifest stored by the last client-side apply, or `undefined` when there is none (or it is not valid). */
export function lastAppliedConfiguration(live: unknown): JsonObject | undefined {
  const text = annotationOf(live, LAST_APPLIED_ANNOTATION);
  if (text === undefined) return undefined;
  try {
    const parsed = parseJson(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function threeWayDiff(
  original: JsonObject,
  target: JsonObject,
  live: JsonObject,
  strict: boolean,
): DiffResult {
  const before = withoutNamespace(original);
  const after = withoutNamespace(target);
  const struct = structForObject(before);
  if (!struct) {
    const known = keepFieldsOf(before, live) as JsonObject;
    const predicted = applyMergePatch(live, createThreeWayMergePatch(before, after, known)) as JsonObject;
    return result(live, predicted);
  }
  const { group, kind } = gvkOf(before);
  const current =
    kind === 'StatefulSet' && (group === 'apps' || group === 'extensions')
      ? claimTemplatesOf(before, live)
      : live;
  const options = { struct, strict };
  const predicted = applyStrategicPatch(
    live,
    createThreeWayStrategicPatch(before, after, current, options),
    options,
  );
  return result(addDefaults(live, options), addDefaults(predicted, options));
}

/** Adds defaults and nothing else: unknown fields stay, and so does the way values are written. */
function addDefaults(object: JsonObject, options: { struct: StructSchema; strict: boolean }): JsonObject {
  const decoded = decodeStruct(object, options.struct);
  if (!decoded) return object;
  const patch = createTwoWayStrategicPatch(decoded, withDefaults(decoded, options.struct), options);
  return applyStrategicPatch(object, patch, options);
}

const result = (normalizedLive: JsonObject, predictedLive: JsonObject): DiffResult => ({
  modified: !equalJson(normalizedLive, predictedLive),
  normalizedLive,
  predictedLive,
});

function withoutNamespace(object: JsonObject): JsonObject {
  const metadata = getObject(object, 'metadata');
  if (!metadata) return object;
  const { namespace: _, ...rest } = metadata;
  const annotations = rest.annotations;
  if (annotations === null || (isObject(annotations) && Object.keys(annotations).length === 0))
    delete rest.annotations;
  return { ...object, metadata: rest };
}

/** The live StatefulSet with only those claim template fields that the manifest sets: the rest are defaults. */
function claimTemplatesOf(original: JsonObject, live: JsonObject): JsonObject {
  const wanted = getPath(original, 'spec', 'volumeClaimTemplates');
  const actual = getPath(live, 'spec', 'volumeClaimTemplates');
  if (!Array.isArray(wanted) || !Array.isArray(actual)) return live;
  return {
    ...live,
    spec: { ...(live.spec as JsonObject), volumeClaimTemplates: keepFieldsOf(wanted, actual) },
  };
}

/** Keeps only the fields of `live` that `config` also has, recursively. */
export function keepFieldsOf(config: unknown, live: unknown): unknown {
  if (isObject(config) && isObject(live)) {
    const kept: JsonObject = {};
    for (const key of Object.keys(config)) {
      const value = own(live, key);
      if (value !== undefined) setOwn(kept, key, keepFieldsOf(config[key], value));
    }
    return kept;
  }
  if (Array.isArray(config) && Array.isArray(live)) {
    return live.map((item, i) => (i < config.length ? keepFieldsOf(config[i], item) : item));
  }
  return live;
}

// ---------------------------------------------------------------------------------------------------------------
// Normalization

/** Prepares an object for comparison and returns it. Changes its argument. */
export function normalizeResource(object: JsonObject, options: DiffOptions = {}): JsonObject {
  deletePath(object, 'metadata', 'creationTimestamp');
  const { group, kind } = gvkOf(object);
  if (group === '' && kind === 'Secret') normalizeSecret(object);
  else if (group === '' && kind === 'Endpoints') normalizeEndpoints(object);
  else if (group === 'rbac.authorization.k8s.io' && (kind === 'Role' || kind === 'ClusterRole')) {
    if (options.ignoreAggregatedRoles && isObject(own(object, 'aggregationRule'))) object.rules = null;
    else if (Array.isArray(object.rules) && object.rules.length === 0) object.rules = null;
  }
  return options.normalize ? options.normalize(object) : object;
}

/** Moves `stringData` into `data`, in place, as the API server does. */
export function normalizeSecret(secret: JsonObject): void {
  const stringData = own(secret, 'stringData');
  if (isObject(stringData)) {
    const data: JsonObject = isObject(own(secret, 'data')) ? { ...(secret.data as JsonObject) } : {};
    for (const key of Object.keys(stringData)) {
      const value = stringData[key];
      setOwn(data, key, typeof value === 'string' ? Buffer.from(value, 'utf8').toString('base64') : value);
    }
    secret.data = data;
    delete secret.stringData;
  }
  const data = own(secret, 'data');
  if (!isObject(data) || !decodeStruct(secret, structForKind('v1', 'Secret')!)) return;
  for (const key of Object.keys(data)) if (data[key] === null) data[key] = '';
  if (Object.keys(data).length === 0) secret.data = null;
}

/** Sorts subsets, addresses and ports, since their order has no meaning. */
function normalizeEndpoints(object: JsonObject): void {
  const decoded = decodeStruct(object, structForKind('v1', 'Endpoints')!);
  if (!decoded) return;
  Object.assign(object, decoded);
  if (!Array.isArray(object.subsets)) return;
  const byText = (list: unknown): unknown => (Array.isArray(list) ? sortByJson(list) : list);
  object.subsets = sortByJson(
    object.subsets.map((subset) => {
      if (!isObject(subset)) return subset;
      const sorted: JsonObject = { ...subset };
      for (const key of ['addresses', 'notReadyAddresses'])
        if (own(sorted, key) !== undefined) sorted[key] = byText(sorted[key]);
      if (Array.isArray(sorted.ports)) {
        sorted.ports = sortByJson(
          sorted.ports.map((port) => (isObject(port) ? { ...port, protocol: port.protocol || 'TCP' } : port)),
        );
      }
      return sorted;
    }),
  );
}

function sortByJson(list: unknown[]): unknown[] {
  return list
    .map((item) => ({ item, text: stringifyJson(item) }))
    .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
    .map(({ item }) => item);
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets

const HIDDEN = '++++++++';

/**
 * Replaces secret values with `++++++++` in copies of both objects. Equal values get equal replacements and different
 * values get different ones, so a diff still shows which keys change.
 */
export function hideSecretData(
  target: JsonObject | null | undefined,
  live: JsonObject | null | undefined,
  hideAnnotations: readonly string[] = [],
): { target: JsonObject | null; live: JsonObject | null } {
  const sides = [target, live].map((object) => (object ? cloneJson(object) : null));
  const lastApplied = sides.map((object) => {
    const text = annotationOf(object, LAST_APPLIED_ANNOTATION);
    return text === undefined ? undefined : (lastAppliedConfiguration(object) ?? 'invalid');
  });
  const objects = [...sides, ...lastApplied].filter(isObject);
  const keys = new Set<string>();
  for (const object of objects) {
    normalizeSecret(object);
    for (const key of Object.keys(getObject(object, 'data') ?? {})) keys.add(key);
  }
  for (const key of keys) hideValue(objects, ['data'], key);
  for (const name of hideAnnotations) hideValue(objects, ['metadata', 'annotations'], name);

  sides.forEach((object, i) => {
    const applied = lastApplied[i];
    if (!object || applied === undefined) return;
    const hidden = applied === 'invalid' || hideAnnotations.includes(LAST_APPLIED_ANNOTATION);
    setPath(
      object,
      ['metadata', 'annotations', LAST_APPLIED_ANNOTATION],
      hidden ? HIDDEN : stringifyJson(applied),
    );
  });
  return { target: sides[0] ?? null, live: sides[1] ?? null };
}

function hideValue(objects: readonly JsonObject[], path: readonly string[], key: string): void {
  const replacements = new Map<string, string>();
  let next = HIDDEN;
  for (const object of objects) {
    const container = getObject(object, ...path);
    const value = own(container, key);
    if (container === undefined || value === undefined) continue;
    const text = value === null ? '' : String(value);
    let replacement = replacements.get(text);
    if (replacement === undefined) {
      replacement = next;
      next += '++++';
      replacements.set(text, replacement);
    }
    container[key] = replacement;
  }
}
