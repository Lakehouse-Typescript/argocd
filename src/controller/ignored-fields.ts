/** Keeps a sync from touching fields that the ignore rules leave to others. */
import { cloneJson, equalJson, isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { applyMergePatch, createMergePatch } from '../json/patch.ts';
import { applyStrategicPatch, createThreeWayStrategicPatch } from '../kube/strategic-merge.ts';
import { structForObject } from '../kube/typed.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { normalizePairs, type ObjectPair, type StateDiffOptions } from './state-diff.ts';

/** Returns each target with the live values of the fields that the rules ignore. */
export function keepIgnoredFields(
  pairs: readonly ObjectPair[],
  options: StateDiffOptions,
): (KubernetesObject | undefined)[] {
  const normalized = normalizePairs(pairs, options);
  return pairs.map(({ target, live }, index) => {
    const { target: normalizedTarget, live: normalizedLive } = normalized[index]!;
    if (!target || !live || !normalizedTarget) return normalizedTarget && target;
    const patched = withLiveValues(normalizedTarget, live, normalizedLive);
    restoreOtherFields(patched, target, normalizedTarget, normalizedLive ?? {});
    return patched as KubernetesObject;
  });
}

/** Applies to the target what the rules removed from the live object. */
function withLiveValues(
  target: KubernetesObject,
  live: KubernetesObject,
  normalizedLive: KubernetesObject | undefined,
): JsonObject {
  // The status belongs to the controller of the resource. A sync that applies it would become its owner.
  const { status: _, ...wanted } = live;
  const { status: __, ...current } = normalizedLive ?? {};
  if (!structForObject(target)) {
    return applyMergePatch(target, cloneJson(createMergePatch(current, wanted))) as JsonObject;
  }
  const strict = { struct: structForObject(target), strict: true };
  return applyStrategicPatch(target, createThreeWayStrategicPatch(wanted, wanted, current, strict), strict);
}

/**
 * Undoes changes of fields that are not ignored. Some fields can only be patched as a whole, so an ignored part of them
 * brings the rest of the live value along.
 */
function restoreOtherFields(
  patched: JsonObject,
  target: JsonObject,
  normalizedTarget: JsonObject,
  normalizedLive: JsonObject,
): void {
  for (const key of Object.keys(target)) {
    const values = [own(patched, key), target[key], own(normalizedTarget, key)] as const;
    const [current, wanted, normalized] = values;
    if (isObject(current) && isObject(wanted) && isObject(normalized)) {
      const live = own(normalizedLive, key);
      restoreOtherFields(current, wanted, normalized, isObject(live) ? live : {});
    } else if (Object.hasOwn(normalizedTarget, key) && equalJson(normalized, wanted)) {
      setOwn(patched, key, cloneJson(wanted));
    }
  }
  for (const key of Object.keys(patched)) {
    if (!Object.hasOwn(target, key) && Object.hasOwn(normalizedLive, key)) delete patched[key];
  }
}
