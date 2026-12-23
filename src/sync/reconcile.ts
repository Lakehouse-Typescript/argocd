/** Pairs the objects an application wants with the objects that are live. */
import { compareStrings, getString } from '../json/index.ts';
import { gvkOf, type KubernetesObject, keyText, nameOf, namespaceOf } from '../kube/types.ts';
import { isHook, isIgnored } from './annotations.ts';

/** A wanted object with its live counterpart. Without a target the live object has to be pruned. */
export interface ReconciledResource {
  target?: KubernetesObject;
  live?: KubernetesObject;
}

/** The result of {@link reconcile}. */
export interface Reconciliation {
  resources: ReconciledResource[];
  hooks: KubernetesObject[];
}

/**
 * Pairs targets with live objects.
 *
 * @param live live objects by {@link keyText}; not changed
 * @param namespace namespace of targets that name none
 * @param isNamespaced whether a kind lives in namespaces, or `undefined` when nobody knows
 */
export function reconcile(
  targets: readonly KubernetesObject[],
  live: ReadonlyMap<string, KubernetesObject>,
  namespace: string,
  isNamespaced: (group: string, kind: string) => boolean | undefined,
): Reconciliation {
  const wanted = targets.filter((target) => !isIgnored(target));
  const objects = wanted.filter((target) => !isHook(target));

  const possibleKeys = (target: KubernetesObject): string[] => {
    const { group, kind } = gvkOf(target);
    const namespaced = isNamespaced(group, kind);
    // Try both when the scope is unknown: a live object that is not found would be deleted.
    const namespaces = [
      ...(namespaced !== false ? [namespaceOf(target) || namespace] : []),
      ...(namespaced !== true ? [''] : []),
    ];
    return namespaces.map((candidate) =>
      keyText({ group, kind, namespace: candidate, name: nameOf(target) }),
    );
  };
  const remaining = withoutDuplicates(new Set(objects.flatMap(possibleKeys)), live);

  const resources: ReconciledResource[] = objects.map((target) => {
    const key = possibleKeys(target).find((candidate) => remaining.has(candidate));
    const found = key === undefined ? undefined : remaining.get(key);
    if (key === undefined || found === undefined) return { target };
    remaining.delete(key);
    return { target, live: found };
  });
  // The cluster cache has no fixed order, but messages that name some of the resources must not change all the time.
  for (const [, orphan] of [...remaining].sort(([a], [b]) => compareStrings(a, b)))
    resources.push({ live: orphan });
  return { resources, hooks: wanted.filter(isHook) };
}

/**
 * Drops live objects that are served a second time under another group, such as an Ingress in `extensions` and in
 * `networking.k8s.io`. Keeps those the application names, and at least one of each.
 */
function withoutDuplicates(
  wanted: ReadonlySet<string>,
  live: ReadonlyMap<string, KubernetesObject>,
): Map<string, KubernetesObject> {
  const result = new Map(live);
  const copies = new Map<string, string[]>();
  for (const [key, object] of live) {
    const uid = getString(object, 'metadata', 'uid');
    copies.set(uid, [...(copies.get(uid) ?? []), key]);
  }
  for (const keys of copies.values()) {
    let left = keys.length;
    for (const key of keys.sort(compareStrings)) {
      if (left <= 1) break;
      if (wanted.has(key)) continue;
      result.delete(key);
      left--;
    }
  }
  return result;
}
