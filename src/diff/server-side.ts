/**
 * Compares a desired manifest with the live object by asking the API server: a server-side apply as a dry run tells
 * what the object would look like, including defaults and conversions that only the server knows.
 */
import { ArgoError, wrapError } from '../errors.ts';
import { cloneJson, deletePath, equalJson, isObject, type JsonObject } from '../json/index.ts';
import { canonicalize } from '../kube/typed.ts';
import { type GroupVersionKind, gvkOf, type KubernetesObject, nameOf } from '../kube/types.ts';
import { FieldSet, type Path, type TypedValue, type TypeParser } from '../smd/index.ts';
import { goType } from '../smd/value.ts';
import {
  createOrDeleteResult,
  type DiffOptions,
  type DiffResult,
  LAST_APPLIED_ANNOTATION,
  normalizeResource,
} from './index.ts';

/** Applies a manifest with server-side apply as a dry run. Returns the object with its `metadata.managedFields`. */
export type ServerSideDryRun = (
  config: KubernetesObject,
  manager: string,
  signal?: AbortSignal,
) => Promise<KubernetesObject>;

/** Options of {@link serverSideDiff}. */
export interface ServerSideDiffOptions extends DiffOptions {
  dryRun: ServerSideDryRun;
  /** Name of the field manager that syncs the resource. */
  manager: string;
  /** The types of the cluster. Only needed to ignore the changes of mutating webhooks. */
  parser?: TypeParser | undefined;
  /** Leave out changes that mutating webhooks make to the applied object. Default `true`. */
  ignoreMutationWebhook?: boolean;
  signal?: AbortSignal | undefined;
}

const NOTHING_TO_COMPARE =
  'error calculating server side diff: error handling resource creation or deletion: both live and config are null objects';

/**
 * Compares the desired manifest with the live object using a server-side apply dry run. The server is not asked when
 * the resource is going to be created or deleted. At least one of the objects must be given.
 */
export async function serverSideDiff(
  config: JsonObject | null | undefined,
  live: JsonObject | null | undefined,
  options: ServerSideDiffOptions,
): Promise<DiffResult> {
  // Ignored fields must reach the server, which may require them. They are removed after the dry run.
  const { normalize: _, ...early } = options;
  const target = config ? normalizeResource(cloneJson(canonicalize(config)), early) : undefined;
  const actual = live ? normalizeResource(cloneJson(canonicalize(live)), early) : undefined;
  if (!target && !actual) throw new ArgoError('INVALID_ARGUMENT', NOTHING_TO_COMPARE);
  if (!target || !actual) return createOrDeleteResult(target, actual);
  try {
    const applied = await predict(target, actual, options);
    // The result of a merge shares parts with the live object.
    const predictedLive = comparable(cloneJson(canonicalize(applied)), options);
    const normalizedLive = comparable(actual, options);
    return { modified: !equalJson(predictedLive, normalizedLive), normalizedLive, predictedLive };
  } catch (error) {
    throw wrapError('error calculating server side diff: serverSideDiff error', error);
  }
}

async function predict(
  config: KubernetesObject,
  live: KubernetesObject,
  options: ServerSideDiffOptions,
): Promise<KubernetesObject> {
  const resource = `${config.kind ?? ''}/${nameOf(config)}`;
  let applied: KubernetesObject;
  try {
    applied = await options.dryRun(config, options.manager, options.signal);
  } catch (error) {
    throw wrapError(`error running server side apply in dryrun mode for resource ${resource}`, error);
  }
  if (options.ignoreMutationWebhook === false) return applied;
  try {
    return removeWebhookMutation(applied, live, options.parser, options.manager);
  } catch (error) {
    throw wrapError(`error removing non config mutations for resource ${resource}`, error);
  }
}

/** Removes what differs after every apply or is ignored. Changes its argument. */
function comparable(object: JsonObject, options: DiffOptions): JsonObject {
  const result: unknown = normalizeResource(object, options);
  if (!isObject(result)) {
    throw new ArgoError('INVALID_ARGUMENT', 'the ignore rules leave nothing to compare');
  }
  deletePath(result, 'metadata', 'managedFields');
  deletePath(result, 'metadata', 'resourceVersion');
  deletePath(result, 'metadata', 'generation');
  deletePath(result, 'metadata', 'annotations', LAST_APPLIED_ANNOTATION);
  return result;
}

const failed = (message: string): ArgoError => new ArgoError('COMPARISON_FAILED', message);

function attempt<T>(context: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new ArgoError('COMPARISON_FAILED', wrapError(context, error).message, { cause: error });
  }
}

const gvkText = ({ group, version, kind }: GroupVersionKind): string => `${group}/${version}, Kind=${kind}`;

/**
 * Undoes the changes that mutating webhooks made in a server-side apply. `predictedLive`, the result of the apply, says
 * in its `metadata.managedFields` which fields `manager` set; all other fields get the value that they have in `live`.
 * The arguments are not modified, but the result shares parts with them.
 */
export function removeWebhookMutation(
  predictedLive: KubernetesObject,
  live: KubernetesObject,
  parser: TypeParser | undefined,
  manager: string,
): KubernetesObject {
  if (!predictedLive.metadata?.managedFields?.length) {
    const resource = `${predictedLive.kind ?? ''}/${nameOf(predictedLive)}`;
    throw failed(`predictedLive for resource ${resource} must have the managedFields`);
  }
  const gvk = gvkOf(predictedLive);
  const type = parser?.typeOf(gvk);
  if (!type) throw failed(`unable to resolve parseableType for GroupVersionKind: ${gvkText(gvk)}`);
  const parse = (name: string, object: JsonObject): TypedValue =>
    attempt(`error converting ${name} from unstructured to ${gvkText(gvk)}`, () => type.parse(object));
  const typedPredicted = parse('predicted live state', predictedLive);
  const typedLive = parse('live state', live);

  const owned = fieldsOf(manager, predictedLive);
  if (owned.isEmpty) throw failed(`no managed fields found for manager: ${manager}`);
  const allFields = attempt('error converting predicted live state to FieldSet', () =>
    typedPredicted.toFieldSet(),
  );
  const notOwned = withoutAncestorsOf(owned, allFields.difference(owned));
  const { removed } = attempt('error comparing predicted resource to live resource', () =>
    typedLive.compare(typedPredicted),
  );
  const released = removed.isEmpty ? removed : removedBy(manager, live, removed.difference(notOwned));

  const mine = typedPredicted.removeItems(withoutCompositeKeys(notOwned));
  // The merge brings back the fields that the apply removed.
  const result = attempt('error applying predicted live to live state', () => typedLive.merge(mine));
  const { value } = result.removeItems(released);
  if (!isObject(value)) {
    throw failed(`error converting live typedValue: expected map got ${goType(value)}`);
  }
  return value;
}

/** The fields that a manager owns, over all of its entries. */
function fieldsOf(manager: string, object: KubernetesObject): FieldSet {
  return (object.metadata?.managedFields ?? [])
    .filter((entry) => (entry.manager ?? '') === manager)
    .map(({ fieldsV1 }) => attempt('error building managedFields set', () => FieldSet.fromFieldsV1(fieldsV1)))
    .reduce((all, fields) => all.union(fields), new FieldSet());
}

/**
 * Keeps the removed fields that the manager owned. A server-side apply removes no others: what else is missing was
 * removed by somebody else after `live` was read.
 */
function removedBy(manager: string, live: KubernetesObject, removed: FieldSet): FieldSet {
  const owned = fieldsOf(manager, live);
  return removed.difference(withoutAncestorsOf(owned, removed.difference(owned)));
}

function filterPaths(fields: FieldSet, keep: (path: Path) => boolean): FieldSet {
  const result = new FieldSet();
  fields.forEach((path) => {
    if (keep(path)) result.insert(path);
  });
  return result;
}

/**
 * Leaves out the paths above an owned field. With `x-kubernetes-preserve-unknown-fields` the owned fields do not include
 * the maps they are in, and removing such a map would remove the owned field too.
 */
const withoutAncestorsOf = (owned: FieldSet, fields: FieldSet): FieldSet =>
  filterPaths(fields, (path) => {
    let below = owned;
    for (const element of path) below = below.withPrefix(element);
    return below.isEmpty;
  });

/** Leaves out key fields of list items that have several: without them the items could not be told apart. */
const withoutCompositeKeys = (fields: FieldSet): FieldSet =>
  filterPaths(fields, (path) => {
    const name = path.at(-1);
    return !path.some(
      (element) =>
        typeof element === 'object' &&
        'key' in element &&
        element.key.length > 1 &&
        element.key.some(([key]) => key === name),
    );
  });
