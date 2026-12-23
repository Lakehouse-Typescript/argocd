/** The objects that the cache tests of gitops-engine work with. */
import { detailsOf, type ResourceInfo } from '../../../src/cluster/info.ts';
import { ownersOf, Resource } from '../../../src/cluster/resource.ts';
import type { KubernetesObject, OwnerReference } from '../../../src/kube/types.ts';

const CREATED_AT = '2018-09-20T06:47:27Z';

/** Metadata of an object in the namespace `default`; `uid` and `owners` are left out when not given. */
export interface ObjectOptions {
  namespace?: string;
  uid?: string;
  owners?: OwnerReference[];
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

/** An object with little more than its metadata. The namespace is `default`, or none when it is empty. */
export function makeObject(
  apiVersion: string,
  kind: string,
  name: string,
  { namespace = 'default', uid, owners, labels, annotations }: ObjectOptions = {},
  rest: KubernetesObject = {},
): KubernetesObject {
  return {
    apiVersion,
    kind,
    ...rest,
    metadata: {
      name,
      ...(namespace === '' ? {} : { namespace }),
      ...(uid === undefined ? {} : { uid }),
      ...(labels ? { labels } : {}),
      ...(annotations ? { annotations } : {}),
      ...(owners ? { ownerReferences: owners } : {}),
      creationTimestamp: CREATED_AT,
      resourceVersion: '123',
    },
  };
}

/** An owner reference. Its `uid` may be empty, which the API server does not allow. */
export const ownedBy = (apiVersion: string, kind: string, name: string, uid = ''): OwnerReference => ({
  apiVersion,
  kind,
  name,
  uid,
});

export const deployment = makeObject('apps/v1', 'Deployment', 'helm-guestbook', {
  uid: '3',
  labels: { 'app.kubernetes.io/instance': 'helm-guestbook' },
});
const ofDeployment = {
  uid: '2',
  annotations: { 'deployment.kubernetes.io/revision': '2' },
  owners: [ownedBy('apps/v1beta1', 'Deployment', 'helm-guestbook', '3')],
};
export const replicaSet = makeObject('apps/v1', 'ReplicaSet', 'helm-guestbook-rs', ofDeployment);
/** The same object as {@link replicaSet} in another API group. */
export const extensionsReplicaSet = makeObject(
  'extensions/v1beta1',
  'ReplicaSet',
  'helm-guestbook-rs',
  ofDeployment,
);
export const pod1 = makeObject('v1', 'Pod', 'helm-guestbook-pod-1', {
  uid: '1',
  owners: [ownedBy('apps/v1', 'ReplicaSet', 'helm-guestbook-rs', '2')],
});
/** Its owner reference has no unique id. */
export const pod2 = makeObject('v1', 'Pod', 'helm-guestbook-pod-2', {
  uid: '4',
  owners: [ownedBy('apps/v1', 'ReplicaSet', 'helm-guestbook-rs')],
});

/** A cluster-scoped object that owns {@link namespacedChild} and {@link clusterChild}. */
export const clusterParent = makeObject('v1', 'Namespace', 'test-cluster-parent', {
  namespace: '',
  uid: 'cluster-parent-123',
});
const ofClusterParent = [ownedBy('v1', 'Namespace', 'test-cluster-parent', 'cluster-parent-123')];
export const namespacedChild = makeObject('v1', 'Pod', 'namespaced-child', {
  namespace: 'test-namespace',
  uid: 'namespaced-child-456',
  owners: ofClusterParent,
});
export const clusterChild = makeObject('rbac.authorization.k8s.io/v1', 'ClusterRole', 'cluster-child', {
  namespace: '',
  uid: 'cluster-child-789',
  owners: ofClusterParent,
});

/** A custom resource definition for namespaced objects. */
export const definition = (
  group: string,
  plural: string,
  kind: string,
  versions = ['v1'],
): KubernetesObject =>
  makeObject('apiextensions.k8s.io/v1', 'CustomResourceDefinition', `${plural}.${group}`, { namespace: '' }, {
    spec: {
      group,
      names: { plural, singular: kind.toLowerCase(), kind, listKind: `${kind}List` },
      scope: 'Namespaced',
      versions: versions.map((name, index) => ({ name, served: true, storage: index === 0, schema: {} })),
    },
  } as KubernetesObject);

/** The details of an object, as if the application `appName` had deployed it. */
export const infoOf = (object: KubernetesObject, appName = ''): ResourceInfo => ({
  ...detailsOf(object),
  appName,
  health: undefined,
  manifestHash: undefined,
});

/** An object as the cache keeps it. */
export const makeResource = (object: KubernetesObject, appName = ''): Resource =>
  new Resource(object, {
    owners: ownersOf(object),
    info: infoOf(object, appName),
    keepManifest: false,
    compress: false,
  });
