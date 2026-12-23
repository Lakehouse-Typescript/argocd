/** Walks along the owners and children of objects. The walks keep their own stack: users can build long chains. */
import type { Resource } from './resource.ts';
import { ownerKey, type ResourceStore } from './resource-store.ts';

/** Gets each object of a tree with all objects of its namespace. The children are left out when it returns false. */
export type HierarchyVisitor = (resource: Resource, siblings: ReadonlyMap<string, Resource>) => boolean;

/**
 * Visits the objects with the given keys and everything that belongs to them, each once. Cluster-scoped objects can
 * own objects in namespaces.
 */
export function iterateHierarchy(
  store: ResourceStore,
  keys: Iterable<string>,
  visit: HierarchyVisitor,
): void {
  const visited = new Set<string>();
  const enter = (resource: Resource): boolean => {
    if (visited.has(resource.key) || !visit(resource, store.inNamespace(resource.namespace))) return false;
    visited.add(resource.key);
    return true;
  };
  const clusterScoped: Resource[] = [];
  for (const key of keys) {
    const root = store.get(key);
    if (!root) continue;
    if (root.namespace === '') clusterScoped.push(root);
    if (enter(root)) descend(root, (owner) => store.childrenInNamespace(owner), enter);
  }

  const inSameNamespace = (owner: Resource): Resource[] =>
    store.childrenByUid(owner).filter((child) => child.namespace === owner.namespace);
  const expanded = new Set<Resource>();
  for (const owner of clusterScoped) {
    if (expanded.has(owner)) continue;
    expanded.add(owner);
    for (const child of store.childrenByUid(owner)) {
      const wasVisited = visited.has(child.key);
      if (!wasVisited) {
        if (!enter(child)) continue;
        descend(child, inSameNamespace, enter);
      }
      // The loop goes on with it: an owner of owners, such as the packages of Crossplane.
      if (child.namespace === '') clusterScoped.push(child);
    }
  }
}

/** Depth first through everything below `root`. */
function descend(
  root: Resource,
  childrenOf: (owner: Resource) => Resource[],
  enter: (resource: Resource) => boolean,
): void {
  const stack = [childrenOf(root).values()];
  for (let children = stack.at(-1); children !== undefined; children = stack.at(-1)) {
    const next = children.next();
    if (next.done) stack.pop();
    else if (enter(next.value)) stack.push(childrenOf(next.value).values());
  }
}

/**
 * Instance name of the application that an object belongs to: its own, or that of the first owner that has one. It is
 * empty when there is none, and also when objects own each other in a circle.
 */
export function applicationOf(resource: Resource, siblings: ReadonlyMap<string, Resource>): string {
  if (resource.info.appName !== '' || resource.owners.length === 0) return resource.info.appName;
  const state = new Map([[resource, 'open']]);
  const stack = [{ resource, owners: resource.owners.values() }];
  for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
    const next = top.owners.next();
    if (next.done) {
      state.set(top.resource, 'done');
      stack.pop();
      continue;
    }
    const owner = siblings.get(ownerKey(top.resource, next.value));
    if (!owner || state.get(owner) === 'done') continue;
    if (state.get(owner) === 'open') return '';
    if (owner.info.appName !== '') return owner.info.appName;
    state.set(owner, 'open');
    stack.push({ resource: owner, owners: owner.owners.values() });
  }
  return '';
}
