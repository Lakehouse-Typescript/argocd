/** One object as the cluster cache keeps it: its identity, its owners and only sometimes its manifest. */
import { gunzipSync, gzipSync } from 'node:zlib';
import { getArray, getString, own, parseJson, stringifyJson } from '../json/index.ts';
import {
  annotationOf,
  gvkOf,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  type OwnerReference,
} from '../kube/types.ts';
import type { ResourceInfo } from './info.ts';

/** Names one object, including its version and its unique id. */
export interface ObjectReference {
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
  uid: string;
}

/** An owner of an object. The `uid` is empty when only the name of the owner is known. */
export type Owner = Pick<OwnerReference, 'apiVersion' | 'kind' | 'name' | 'uid'>;

/** What {@link Resource} is made of besides the object. */
export interface ResourceOptions {
  owners: readonly Owner[];
  info: ResourceInfo;
  keepManifest: boolean;
  /** Keep the manifest compressed: a quarter of the memory for about 50 µs more per use. */
  compress: boolean;
}

/** A live object in the cluster cache. Large clusters have many, so it has few fields and always the same ones. */
export class Resource implements ObjectReference {
  /** See `keyText`. */
  readonly key: string;
  readonly group: string;
  readonly apiVersion: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  readonly uid: string;
  readonly resourceVersion: string;
  readonly createdAt: string | undefined;
  readonly info: ResourceInfo;
  /** Owners according to the object, and those that Kubernetes only implies. The cache updates the list. */
  owners: readonly Owner[];
  /** Beginnings of the names of volume claims that belong to this StatefulSet, up to the number of the pod. */
  readonly claimNames: readonly string[] | undefined;
  readonly #manifest: KubernetesObject | Buffer | undefined;

  constructor(object: KubernetesObject, options: ResourceOptions) {
    const { group, kind } = gvkOf(object);
    this.group = group;
    this.apiVersion = getString(object, 'apiVersion');
    this.kind = kind;
    this.namespace = namespaceOf(object);
    this.name = nameOf(object);
    this.key = keyText(this);
    this.uid = getString(object, 'metadata', 'uid');
    this.resourceVersion = getString(object, 'metadata', 'resourceVersion');
    this.createdAt = getString(object, 'metadata', 'creationTimestamp') || undefined;
    this.info = options.info;
    this.owners = options.owners;
    this.claimNames = claimNamesOf(object);
    this.#manifest = options.keepManifest ? pack(object, options.compress) : undefined;
  }

  get hasManifest(): boolean {
    return this.#manifest !== undefined;
  }

  /** The whole object, if the cache keeps it. Must not be changed. */
  get manifest(): KubernetesObject | undefined {
    if (!Buffer.isBuffer(this.#manifest)) return this.#manifest;
    return parseJson(gunzipSync(this.#manifest).toString('utf8')) as KubernetesObject;
  }

  /** True for kinds whose owner is found by comparing names. */
  get mayBeClaimed(): boolean {
    return this.group === '' && this.kind === 'PersistentVolumeClaim';
  }

  /**
   * True when a volume claim belongs to this StatefulSet: it is named `<template>-<set>-<number>`. Like in the
   * original, any text may come before.
   */
  claims(claim: Resource): boolean {
    if (!this.claimNames || !claim.mayBeClaimed) return false;
    const end = /-\d+$/.exec(claim.name)?.index;
    if (end === undefined) return false;
    const base = claim.name.slice(0, end);
    return this.claimNames.some((name) => base.endsWith(name));
  }
}

function pack(object: KubernetesObject, compress: boolean): KubernetesObject | Buffer {
  if (!compress) return object;
  const packed = gzipSync(stringifyJson(object), { level: 1 });
  // The result is the used part of a larger buffer, which would stay in memory as well.
  const exact = Buffer.allocUnsafeSlow(packed.length);
  packed.copy(exact);
  return exact;
}

function claimNamesOf(object: KubernetesObject): string[] | undefined {
  const { group, kind } = gvkOf(object);
  if (kind !== 'StatefulSet' || (group !== 'apps' && group !== 'extensions')) return undefined;
  const templates = getArray(object, 'spec', 'volumeClaimTemplates');
  if (templates.length === 0) return undefined;
  return templates.map((template) => `${nameOf(template)}-${nameOf(object)}`);
}

/** The owners of an object: those it names, and some that follow from its kind. */
export function ownersOf(object: KubernetesObject): Owner[] {
  const owners = getArray(object, 'metadata', 'ownerReferences').map((owner) => ({
    apiVersion: getString(owner, 'apiVersion'),
    kind: getString(owner, 'kind'),
    name: getString(owner, 'name'),
    uid: getString(owner, 'uid'),
  }));
  const implied = impliedOwner(object, owners.length === 0);
  if (implied) owners.push(implied);
  return owners;
}

function impliedOwner(object: KubernetesObject, hasNoOwner: boolean): Owner | undefined {
  const { group, kind } = gvkOf(object);
  if (group === '' && kind === 'Endpoints' && hasNoOwner)
    return { apiVersion: 'v1', kind: 'Service', name: nameOf(object), uid: '' };
  if (group === '' && kind === 'Secret') return tokenOwner(object);
  if (group === 'operators.coreos.com' && kind === 'ClusterServiceVersion') {
    const name = annotationOf(object, 'olm.operatorGroup') ?? '';
    if (name !== '') return { apiVersion: 'operators.coreos.com/v1', kind: 'OperatorGroup', name, uid: '' };
  }
  return undefined;
}

/** The service account that a token was made for. */
function tokenOwner(secret: KubernetesObject): Owner | undefined {
  if (own(secret, 'type') !== 'kubernetes.io/service-account-token') return undefined;
  const name = annotationOf(secret, 'kubernetes.io/service-account.name') ?? '';
  const uid = annotationOf(secret, 'kubernetes.io/service-account.uid') ?? '';
  return name === '' || uid === '' ? undefined : { apiVersion: 'v1', kind: 'ServiceAccount', name, uid };
}
