/** Cached objects in the form in which the API of Argo CD shows them. */
import type { HealthStatus, HostInfo, HostResourceInfo, ResourceNode, ResourceRef } from '../api/types.ts';
import type { HealthStatus as Health } from '../health/index.ts';
import { getString, own, withoutEmpty } from '../json/index.ts';
import { parseApiVersion } from '../kube/types.ts';
import type { ClusterCache } from './cache.ts';
import { COUNTED_RESOURCES } from './pod-info.ts';
import type { Owner, Resource } from './resource.ts';
import { ownerKey } from './resource-store.ts';

/** Node of a resource tree. `siblings` are all objects of the namespace. */
export function resourceNodeOf(resource: Resource, siblings: ReadonlyMap<string, Resource>): ResourceNode {
  const { info, kind, namespace, name, uid, resourceVersion, createdAt } = resource;
  return withoutEmpty<ResourceNode>({
    ...parseApiVersion(resource.apiVersion),
    kind,
    namespace,
    name,
    uid,
    parentRefs: resource.owners.map((owner) => parentRef(resource, owner, siblings)),
    info: info.info,
    networkingInfo: info.networkingInfo,
    resourceVersion,
    images: info.images,
    health: info.health && healthOf(info.health),
    createdAt,
  });
}

const healthOf = ({ status, message }: Health): HealthStatus => ({
  ...(status === '' ? {} : { status }),
  ...(message === '' ? {} : { message }),
});

/** An owner that is not in the same namespace must be cluster-scoped. */
function parentRef(child: Resource, owner: Owner, siblings: ReadonlyMap<string, Resource>): ResourceRef {
  const { kind, name, uid } = owner;
  const namespace = siblings.has(ownerKey(child, owner)) ? child.namespace : '';
  return withoutEmpty<ResourceRef>({ ...parseApiVersion(owner.apiVersion), kind, namespace, name, uid });
}

/**
 * The nodes on which the given pods run, with what these pods and all other pods request there. `pods` has their
 * `keyText`.
 */
export function hostsOf(
  cache: ClusterCache,
  pods: ReadonlySet<string>,
  nodeLabels: readonly string[],
): HostInfo[] {
  const names = new Set([...pods].map((key) => cache.get(key)?.info.pod?.nodeName ?? ''));
  return [...names].flatMap((name) => {
    const node = cache.get(`/Node//${name}`)?.info.node;
    if (!node) return [];
    const totals = COUNTED_RESOURCES.map((resourceName) => {
      const capacity = node.capacity[resourceName];
      return { resourceName, capacity, requestedByApp: 0, requestedByNeighbors: 0 };
    });
    for (const { key, info } of cache.podsOnNode(name)) {
      const isOurs = pods.has(key);
      if (!info.pod || (!isOurs && ['Succeeded', 'Failed'].includes(info.pod.phase))) continue;
      const field = isOurs ? 'requestedByApp' : 'requestedByNeighbors';
      for (const total of totals) total[field] += info.pod.requests[total.resourceName];
    }
    const labels = nodeLabels
      .filter((label) => own(node.labels, label) !== undefined)
      .map((label) => [label, getString(node.labels, label)] as const);
    const host: HostInfo = { systemInfo: node.systemInfo };
    if (name !== '') host.name = name;
    const resourcesInfo = totals.filter(({ capacity }) => capacity > 0);
    if (resourcesInfo.length > 0) host.resourcesInfo = resourcesInfo.map(withoutEmpty<HostResourceInfo>);
    if (labels.length > 0) host.labels = Object.fromEntries(labels);
    return [host];
  });
}
