/** The objects of a cluster with the indexes that are needed to find them by namespace and by owner. */
import { keyText, parseApiVersion } from '../kube/types.ts';
import type { Owner, Resource } from './resource.ts';

/** The objects of one namespace. Those whose owner is found by name are listed again, so that few are compared. */
interface NamespaceObjects {
  readonly all: Map<string, Resource>;
  readonly volumeClaims: Map<string, Resource>;
  readonly statefulSets: Map<string, Resource>;
}

const NO_OBJECTS: ReadonlyMap<string, Resource> = new Map();

/** Holds the objects of one cluster. Keys are those of `keyText`. */
export class ResourceStore {
  readonly #resources = new Map<string, Resource>();
  /** Cluster-scoped objects are under the empty name. */
  readonly #namespaces = new Map<string, NamespaceObjects>();
  /** Keys of the objects that name the owner with this unique id. */
  readonly #childrenByUid = new Map<string, Set<string>>();
  /** Keys of the objects that know their owner only by name, by {@link nameInKind} of the owner. */
  readonly #childrenByName = new Map<string, Set<string>>();
  /** Objects that carry the instance name of an application. */
  readonly #byApplication = new Map<string, Set<Resource>>();
  readonly #podsByNode = new Map<string, Set<Resource>>();

  get size(): number {
    return this.#resources.size;
  }

  get(key: string): Resource | undefined {
    return this.#resources.get(key);
  }

  values(): IterableIterator<Resource> {
    return this.#resources.values();
  }

  /** The objects of a namespace, or the cluster-scoped ones when it is empty. */
  inNamespace(namespace: string): ReadonlyMap<string, Resource> {
    return this.#namespaces.get(namespace)?.all ?? NO_OBJECTS;
  }

  /** Objects without owner that are tracked by an application, by its instance name. */
  ofApplication(name: string): Iterable<Resource> {
    return this.#byApplication.get(name) ?? [];
  }

  /** The pods on a node. */
  podsOnNode(name: string): Iterable<Resource> {
    return this.#podsByNode.get(name) ?? [];
  }

  /** Adds an object or replaces the one with the same key, and connects it with its owners and children. */
  set(resource: Resource): void {
    const { key } = resource;
    const existing = this.#resources.get(key);
    if (existing) this.#unlink(existing, existing.uid !== resource.uid);

    this.#resources.set(key, resource);
    const siblings = this.#namespaceOf(resource.namespace);
    siblings.all.set(key, resource);
    if (resource.mayBeClaimed) siblings.volumeClaims.set(key, resource);
    if (resource.claimNames) siblings.statefulSets.set(key, resource);
    else siblings.statefulSets.delete(key);

    const { appName, pod } = resource.info;
    if (appName !== '') addTo(this.#byApplication, appName, resource);
    if (pod) addTo(this.#podsByNode, pod.nodeName, resource);
    for (const owner of resource.owners) this.#index(resource, owner);
    if (resource.claimNames)
      for (const claim of siblings.volumeClaims.values())
        this.#setImplied(claim, resource, resource.claims(claim));
    if (resource.mayBeClaimed)
      for (const set of siblings.statefulSets.values()) this.#setImplied(resource, set, set.claims(resource));
  }

  /** Removes an object and returns it. */
  delete(key: string): Resource | undefined {
    const resource = this.#resources.get(key);
    if (!resource) return undefined;
    this.#unlink(resource, true);
    this.#resources.delete(key);
    const siblings = this.#namespaces.get(resource.namespace);
    if (siblings) {
      siblings.all.delete(key);
      siblings.volumeClaims.delete(key);
      siblings.statefulSets.delete(key);
      if (siblings.all.size === 0) this.#namespaces.delete(resource.namespace);
    }
    return resource;
  }

  /** Objects anywhere in the cluster that name the unique id of `owner`. */
  childrenByUid(owner: Resource): Resource[] {
    return owner.uid === '' ? [] : this.#resolve(this.#childrenByUid.get(owner.uid));
  }

  /**
   * Objects in the namespace of `owner` that belong to it, also those that know it only by name. Some objects are
   * served in two API groups; such children come once, and always in the same group.
   */
  childrenInNamespace(owner: Resource): Resource[] {
    const children = new Map<string, Resource>();
    for (const child of [...this.childrenByUid(owner), ...this.#childrenByOwnerName(owner)]) {
      if (child.namespace !== owner.namespace) continue;
      const identity = child.uid || child.key;
      const other = children.get(identity);
      if (!other || other.key > child.key) children.set(identity, child);
    }
    return [...children.values()];
  }

  /** An owner that is served in two API groups has the children that name it in either of them. */
  #childrenByOwnerName(owner: Resource): Resource[] {
    const candidates = this.#resolve(this.#childrenByName.get(nameInKind(owner)));
    return candidates.filter((child) =>
      child.owners.some((reference) => {
        const named = reference.uid === '' ? this.get(ownerKey(child, reference)) : undefined;
        return named === owner || (named !== undefined && named.uid !== '' && named.uid === owner.uid);
      }),
    );
  }

  #resolve(keys: ReadonlySet<string> | undefined): Resource[] {
    const result: Resource[] = [];
    for (const key of keys ?? []) {
      const resource = this.#resources.get(key);
      if (resource) result.push(resource);
    }
    return result;
  }

  #namespaceOf(name: string): NamespaceObjects {
    let objects = this.#namespaces.get(name);
    if (!objects) {
      objects = { all: new Map(), volumeClaims: new Map(), statefulSets: new Map() };
      this.#namespaces.set(name, objects);
    }
    return objects;
  }

  /** Takes an object out of the indexes. Volume claims forget a StatefulSet that is gone for good. */
  #unlink(resource: Resource, isGone: boolean): void {
    const { appName, pod } = resource.info;
    if (appName !== '') removeFrom(this.#byApplication, appName, resource);
    if (pod) removeFrom(this.#podsByNode, pod.nodeName, resource);
    for (const owner of resource.owners) this.#unindex(resource, owner);
    if (!isGone || !resource.claimNames) return;
    for (const claim of this.#namespaces.get(resource.namespace)?.volumeClaims.values() ?? [])
      if (resource.claims(claim)) this.#setImplied(claim, resource, false);
  }

  /** Adds or removes an owner that a volume claim does not name itself. */
  #setImplied(claim: Resource, set: Resource, isOwner: boolean): void {
    const present = claim.owners.find((owner) => owner.uid === set.uid);
    if (isOwner === (present !== undefined)) return;
    if (present) {
      claim.owners = claim.owners.filter((owner) => owner !== present);
      this.#unindex(claim, present);
      return;
    }
    const { apiVersion, kind, name, uid } = set;
    const owner = { apiVersion, kind, name, uid };
    claim.owners = [...claim.owners, owner];
    this.#index(claim, owner);
  }

  #index(child: Resource, owner: Owner): void {
    addTo(...this.#indexOf(child, owner), child.key);
  }

  #unindex(child: Resource, owner: Owner): void {
    removeFrom(...this.#indexOf(child, owner), child.key);
  }

  #indexOf(child: Resource, owner: Owner): [index: Map<string, Set<string>>, key: string] {
    return owner.uid === ''
      ? [this.#childrenByName, nameInKind({ ...owner, namespace: child.namespace })]
      : [this.#childrenByUid, owner.uid];
  }
}

function addTo<T>(index: Map<string, Set<T>>, key: string, member: T): void {
  const members = index.get(key);
  if (members) members.add(member);
  else index.set(key, new Set([member]));
}

function removeFrom<T>(index: Map<string, Set<T>>, key: string, member: T): void {
  const members = index.get(key);
  members?.delete(member);
  if (members?.size === 0) index.delete(key);
}

/** The key of an owner that is in the same namespace. */
export const ownerKey = (child: Resource, owner: Owner): string =>
  keyText({
    group: parseApiVersion(owner.apiVersion).group,
    kind: owner.kind,
    namespace: child.namespace,
    name: owner.name,
  });

const nameInKind = (object: { kind: string; namespace: string; name: string }): string =>
  `${object.kind}/${object.namespace}/${object.name}`;
