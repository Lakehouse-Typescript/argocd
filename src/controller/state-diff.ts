/** Compares the wanted objects of an application with the live ones, following the settings and ignore rules. */
import type { ResourceDiff, ResourceIgnoreDifferences } from '../api/types.ts';
import { mapConcurrent } from '../async.ts';
import {
  annotatedIgnores,
  createNormalizer,
  type Normalizer,
  type NormalizerOptions,
  type ResourceOverrides,
  trustedManagers,
} from '../diff/ignore.ts';
import { type DiffResult, diffResource } from '../diff/index.ts';
import { normalizeManagedFields, resolveParseableType } from '../diff/managed-fields.ts';
import { type ServerSideDryRun, serverSideDiff } from '../diff/server-side.ts';
import { wrapError } from '../errors.ts';
import { cloneJson, stringifyJson } from '../json/index.ts';
import { gvkOf, type KubernetesObject, keyText, resourceKeyOf } from '../kube/types.ts';
import type { TypeParser } from '../smd/index.ts';
import { normalizeTracking } from '../tracking/index.ts';

/** A wanted object with its live counterpart; one of them may be missing. */
export interface ObjectPair {
  target?: KubernetesObject | undefined;
  live?: KubernetesObject | undefined;
}

/** Outcome of the comparison of one pair. */
export interface StateDiff {
  /** True when a sync would change the live object. */
  modified: boolean;
  /** The live object after normalization as JSON, `null` when it does not exist. */
  normalizedLive: string;
  /** The live object as it would be after a sync as JSON, `null` when it is not wanted. */
  predictedLive: string;
}

/** Lets the API server do the comparison, by applying targets without storing the result. */
export interface ServerSideComparison {
  dryRun: ServerSideDryRun;
  /** Also count what mutating webhooks change as a difference. */
  includeMutationWebhook?: boolean;
}

/** Settings of {@link stateDiffs}. */
export interface StateDiffOptions extends NormalizerOptions {
  ignoreDifferences: readonly ResourceIgnoreDifferences[];
  overrides: ResourceOverrides;
  ignoreAggregatedRoles: boolean;
  appLabelKey: string;
  trackingMethod: string;
  /** Results of the last comparison; those of live objects that did not change since are taken over. */
  cached?: readonly ResourceDiff[] | undefined;
  /** The schema of the cluster, for custom resources. */
  types?: TypeParser | undefined;
  /** When given, objects that exist on both sides are compared by the API server. */
  serverSide?: ServerSideComparison | undefined;
  signal?: AbortSignal | undefined;
}

/** Field manager of the controller's server-side applies. */
const FIELD_MANAGER = 'argocd-controller';

/** Dry runs in flight per application. */
const MAX_DRY_RUNS = 10;

/** Compares each pair. The arguments stay unchanged. */
export async function stateDiffs(
  pairs: readonly ObjectPair[],
  options: StateDiffOptions,
): Promise<StateDiff[]> {
  // The rules in annotations are read first, since normalization may remove the annotations.
  const annotated = annotatedIgnores(pairs.map(({ target }) => target));
  let normalized: ObjectPair[];
  try {
    normalized = pairs.map((pair) => alignPair(pair, options));
  } catch (error) {
    throw wrapError('failed to perform pre-diff normalization', error);
  }
  const normalize = lenientNormalizer([...options.ignoreDifferences, ...annotated], options);
  const cached = new Map(options.cached?.map((diff) => [keyText(keyOf(diff)), diff]));

  const compare = async (pair: ObjectPair): Promise<StateDiff> => {
    const known = cached.get(keyText(resourceKeyOf(pair.live ?? pair.target)));
    if (known && (known.resourceVersion ?? '') === (pair.live?.metadata?.resourceVersion ?? '')) {
      return {
        modified: known.modified ?? false,
        normalizedLive: known.normalizedLiveState ?? '',
        predictedLive: known.predictedLiveState ?? '',
      };
    }
    const { modified, normalizedLive, predictedLive } = await comparePair(pair, normalize, options);
    return {
      modified,
      normalizedLive: stringifyJson(normalizedLive),
      predictedLive: stringifyJson(predictedLive),
    };
  };
  try {
    return await mapConcurrent(normalized, MAX_DRY_RUNS, compare);
  } catch (error) {
    throw wrapError(`failed to calculate diff${options.cached ? ' from cache' : ''}`, error);
  }
}

/** Compares a single pair. */
export async function stateDiff(pair: ObjectPair, options: StateDiffOptions): Promise<StateDiff> {
  const [diff] = await stateDiffs([pair], options);
  return diff ?? { modified: false, normalizedLive: 'null', predictedLive: 'null' };
}

/**
 * Applies all rules to copies of the objects without comparing them, for syncs that must respect ignored differences.
 * Unlike a comparison it throws when a rule cannot be applied.
 */
export function normalizePairs(pairs: readonly ObjectPair[], options: StateDiffOptions): ObjectPair[] {
  const annotated = annotatedIgnores(pairs.map(({ target }) => target));
  const aligned = pairs.map((pair) => alignPair(pair, options));
  const normalize = createNormalizer(
    [...options.ignoreDifferences, ...annotated],
    options.overrides,
    options,
  );
  const apply = (object: KubernetesObject | undefined): KubernetesObject | undefined =>
    object && (normalize(cloneJson(object)) as KubernetesObject);
  return aligned.map(({ target, live }) => ({ target: apply(target), live: apply(live) }));
}

const keyOf = ({ group = '', kind = '', namespace = '', name = '' }: ResourceDiff) => ({
  group,
  kind,
  namespace,
  name,
});

/** Aligns the tracking information of both sides and removes what trusted managers own. */
function alignPair({ target, live }: ObjectPair, options: StateDiffOptions): ObjectPair {
  if (!target || !live) return { target, live };
  const tracked = alignTracking(target, live, options);
  const managers = trustedManagers(target, options.ignoreDifferences, options.overrides);
  if (managers.length === 0) return { target, live: tracked };
  const type = resolveParseableType(gvkOf(target), options.types);
  const { live: rest, config } = normalizeManagedFields(tracked, target, managers, type);
  return { target: config, live: rest };
}

function alignTracking(
  target: KubernetesObject,
  live: KubernetesObject,
  { appLabelKey, trackingMethod }: StateDiffOptions,
): KubernetesObject {
  try {
    return normalizeTracking(target, live, appLabelKey, trackingMethod) ?? live;
  } catch {
    // Labels or annotations that are not valid stay as they are and show up as a difference.
    return live;
  }
}

/** A diff with too much in it beats none at all, so rules that do not fit an object only get logged. */
function lenientNormalizer(
  ignores: readonly ResourceIgnoreDifferences[],
  options: StateDiffOptions,
): Normalizer {
  try {
    return createNormalizer(ignores, options.overrides, { ...options, lenient: true });
  } catch (error) {
    throw wrapError('failed to create diff normalizer', error);
  }
}

function comparePair(
  { target, live }: ObjectPair,
  normalize: Normalizer,
  options: StateDiffOptions,
): DiffResult | Promise<DiffResult> {
  const { serverSide, ignoreAggregatedRoles, types, signal } = options;
  if (!serverSide) return diffResource(target, live, { ignoreAggregatedRoles, normalize });
  return serverSideDiff(target, live, {
    ignoreAggregatedRoles,
    normalize,
    dryRun: serverSide.dryRun,
    manager: FIELD_MANAGER,
    parser: types,
    ignoreMutationWebhook: !serverSide.includeMutationWebhook,
    signal,
  });
}
