/** Port of the tests of gitops-engine/pkg/cache about owners and children, and of `Test_getAppRecursive`. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { applicationOf, iterateHierarchy } from '../../src/cluster/hierarchy.ts';
import type { Resource } from '../../src/cluster/resource.ts';
import { ResourceStore } from '../../src/cluster/resource-store.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import {
  clusterChild,
  clusterParent,
  deployment,
  extensionsReplicaSet,
  makeObject,
  makeResource,
  namespacedChild,
  ownedBy,
  pod1,
  pod2,
  replicaSet,
} from './support/guestbook.ts';
import { CLUSTER_ORACLE } from './support/k3s.ts';

function storeOf(...objects: KubernetesObject[]): ResourceStore {
  const store = new ResourceStore();
  for (const object of objects) store.set(makeResource(object));
  return store;
}

const keyOf = (object: KubernetesObject): string => makeResource(object).key;
const keysOf = (...objects: KubernetesObject[]): string[] => objects.map(keyOf).sort();

/** Keys of the visited objects, sorted. `mayDescend` is asked with the kind. */
function visit(
  store: ResourceStore,
  roots: KubernetesObject[],
  mayDescend: (kind: string) => boolean = () => true,
): string[] {
  const visited: string[] = [];
  iterateHierarchy(store, roots.map(keyOf), ({ key, kind }) => {
    visited.push(key);
    return mayDescend(kind);
  });
  return visited.sort();
}

const statefulSet = (name: string, uid: string, claim: string): KubernetesObject =>
  makeObject('apps/v1', 'StatefulSet', name, { uid }, {
    spec: { volumeClaimTemplates: [{ metadata: { name: claim } }] },
  } as KubernetesObject);
const volumeClaim = (name: string, uid = name): KubernetesObject =>
  makeObject('v1', 'PersistentVolumeClaim', name, { uid });

describe('iterateHierarchy', () => {
  const store = storeOf(pod1, pod2, replicaSet, extensionsReplicaSet, deployment);

  test('visits everything below the root', () => {
    assert.deepEqual(visit(store, [deployment]), keysOf(pod1, pod2, replicaSet, deployment));
    assert.deepEqual(visit(store, [replicaSet, deployment]), keysOf(pod1, pod2, replicaSet, deployment));
    assert.deepEqual(visit(store, [extensionsReplicaSet]), keysOf(pod1, pod2, extensionsReplicaSet));
  });

  test('stops where the visitor says so', () => {
    assert.deepEqual(
      visit(store, [deployment], () => false),
      keysOf(deployment),
    );
    assert.deepEqual(
      visit(store, [deployment], (kind) => kind !== 'ReplicaSet'),
      keysOf(deployment, replicaSet),
    );
    assert.deepEqual(
      visit(store, [deployment], (kind) => kind !== 'Pod'),
      keysOf(deployment, replicaSet, pod1, pod2),
    );
  });

  test('takes one of two children that are the same object in two API groups', () => {
    const [child, ...others] = storeOf(deployment, extensionsReplicaSet, replicaSet).childrenInNamespace(
      makeResource(deployment),
    );
    assert.equal(child?.apiVersion, 'apps/v1');
    assert.deepEqual(others, []);
  });

  test('finds the children of cluster-scoped objects', () => {
    const cluster = storeOf(clusterParent, namespacedChild, clusterChild);
    const all = keysOf(clusterParent, namespacedChild, clusterChild);
    assert.deepEqual(visit(cluster, [clusterParent]), all);
    assert.deepEqual(visit(cluster, [clusterParent, namespacedChild, clusterChild]), all);
  });

  test('finds children in namespaces below a cluster-scoped child', () => {
    const grandchild = makeObject('v1', 'Pod', 'grandchild', {
      namespace: 'some-namespace',
      uid: 'grandchild-uid',
      owners: [ownedBy('rbac.authorization.k8s.io/v1', 'ClusterRole', 'cluster-child', 'cluster-child-789')],
    });
    assert.deepEqual(
      visit(storeOf(clusterParent, clusterChild, grandchild), [clusterParent]),
      keysOf(clusterParent, clusterChild, grandchild),
    );
  });

  test('finds children with a cluster-scoped owner that they know only by name when they are roots too', () => {
    const child = makeObject('v1', 'Pod', 'no-uid', {
      namespace: 'test-namespace',
      uid: 'no-uid',
      owners: [ownedBy('v1', 'Namespace', 'test-cluster-parent')],
    });
    assert.deepEqual(
      visit(storeOf(clusterParent, child, clusterChild), [clusterParent, child]),
      keysOf(clusterParent, child, clusterChild),
    );
  });

  test('visits objects that own each other once', () => {
    const own = makeObject('v1', 'Namespace', 'self', {
      namespace: '',
      uid: 'self',
      owners: [ownedBy('v1', 'Namespace', 'self', 'self')],
    });
    assert.deepEqual(visit(storeOf(own), [own]), keysOf(own));
    const [a, b] = ['a', 'b'].map((name) =>
      makeObject('v1', 'Namespace', name, {
        namespace: '',
        uid: name,
        owners: [ownedBy('v1', 'Namespace', name === 'a' ? 'b' : 'a', name === 'a' ? 'b' : 'a')],
      }),
    ) as [KubernetesObject, KubernetesObject];
    assert.deepEqual(visit(storeOf(a, b), [a]), keysOf(a, b));
  });

  test('does not overflow the stack with a long chain', () => {
    const length = 50_000;
    const chain = Array.from({ length }, (_, index) =>
      makeObject('v1', 'ConfigMap', `item-${index}`, {
        uid: `${index}`,
        owners: index === 0 ? [] : [ownedBy('v1', 'ConfigMap', `item-${index - 1}`, `${index - 1}`)],
      }),
    );
    const long = storeOf(...chain);
    assert.equal(visit(long, chain.slice(0, 1)).length, length);
    const last = long.get(keyOf(chain.at(-1) ?? {}));
    assert.equal(applicationOf(last as Resource, long.inNamespace('default')), '');
  });
});

describe('ResourceStore', () => {
  test('connects a service with its endpoints by name, and a service account with its token', () => {
    const service = makeObject('v1', 'Service', 'helm-guestbook', { uid: '4' });
    const endpoints = makeObject('v1', 'Endpoints', 'helm-guestbook');
    const account = makeObject('v1', 'ServiceAccount', 'default', { uid: '123' });
    const token = makeObject(
      'v1',
      'Secret',
      'default-token-123',
      {
        uid: '345',
        annotations: {
          'kubernetes.io/service-account.name': 'default',
          'kubernetes.io/service-account.uid': '123',
        },
      },
      { type: 'kubernetes.io/service-account-token' } as KubernetesObject,
    );
    const other = makeObject('v1', 'Endpoints', 'not-matching-name');
    const store = storeOf(service, endpoints, account, token, other);
    assert.deepEqual(visit(store, [service]), keysOf(service, endpoints));
    assert.deepEqual(visit(store, [account]), keysOf(account, token));
  });

  test('does not confuse owners of the same kind and name in another group', () => {
    const other = {
      ...replicaSet,
      apiVersion: 'somecrd.io/v1',
      metadata: { ...replicaSet.metadata, uid: '123' },
    };
    assert.deepEqual(visit(storeOf(other, pod1, pod2), [other]), keysOf(other));
  });

  test('connects a StatefulSet with its volume claims in any order', () => {
    const set = statefulSet('web', 'set-uid', 'www');
    const claims = ['www-web-0', 'www-web-1'].map((name) => volumeClaim(name));
    const others = ['www1-web-0', 'www-web', 'www-web-internal-0'].map((name) => volumeClaim(name));
    for (const store of [storeOf(set, ...claims, ...others), storeOf(...claims, ...others, set)]) {
      assert.deepEqual(visit(store, [set]), keysOf(set, ...claims));
      assert.deepEqual(store.get(keyOf(volumeClaim('www-web-0')))?.owners, [
        ownedBy('apps/v1', 'StatefulSet', 'web', 'set-uid'),
      ]);
    }
  });

  test('tells StatefulSets with similar names apart', () => {
    const owners = (setName: string, template: string, claim: string): number =>
      storeOf(statefulSet(setName, 'uid', template), volumeClaim(claim)).get(keyOf(volumeClaim(claim)))
        ?.owners.length ?? -1;
    assert.equal(owners('sw-broker', 'emqx-data', 'emqx-data-sw-broker-0'), 1);
    assert.equal(owners('sw-broker', 'emqx-data', 'emqx-data-sw-broker-internal-0'), 0);
    assert.equal(owners('sw-broker', 'volume-2', 'volume-2'), 0);
  });

  test('forgets a StatefulSet that was removed or made again', () => {
    const claim = volumeClaim('www-web-0');
    const store = storeOf(statefulSet('web', 'first', 'www'), claim);
    store.set(makeResource(statefulSet('web', 'second', 'www')));
    assert.deepEqual(
      store.get(keyOf(claim))?.owners.map(({ uid }) => uid),
      ['second'],
    );
    store.set(makeResource(statefulSet('web', 'second', 'other')));
    assert.deepEqual(store.get(keyOf(claim))?.owners, []);
    store.set(makeResource(statefulSet('web', 'second', 'www')));
    store.delete(keyOf(statefulSet('web', '', 'www')));
    assert.deepEqual(store.get(keyOf(claim))?.owners, []);
  });

  test('follows owner references that come and go', () => {
    const without = makeObject('v1', 'Pod', 'child', { namespace: 'test-namespace', uid: 'child' });
    const owners = [ownedBy('v1', 'Namespace', 'test-cluster-parent', 'cluster-parent-123')];
    const withOwner = { ...without, metadata: { ...without.metadata, ownerReferences: owners } };
    const store = storeOf(clusterParent, without);
    const children = (): string[] => store.childrenByUid(makeResource(clusterParent)).map(({ name }) => name);
    assert.deepEqual(children(), []);
    store.set(makeResource(withOwner));
    assert.deepEqual(children(), ['child']);
    store.set(makeResource(without));
    assert.deepEqual(children(), []);
    store.set(makeResource(withOwner));
    store.delete(keyOf(withOwner));
    assert.deepEqual(children(), []);
    assert.deepEqual([...store.inNamespace('test-namespace')], []);
    assert.equal(store.size, 1);
  });

  test('finds objects by application and pods by node', () => {
    const store = new ResourceStore();
    const pod = (name: string, nodeName: string): KubernetesObject =>
      makeObject('v1', 'Pod', name, {}, { spec: { nodeName } } as KubernetesObject);
    store.set(makeResource(pod('a', 'node-1'), 'guestbook'));
    store.set(makeResource(pod('b', 'node-1'), 'other'));
    store.set(makeResource(pod('b', 'node-2')));
    const names = (resources: Iterable<Resource>): string[] => Array.from(resources, ({ name }) => name);
    assert.deepEqual(names(store.ofApplication('guestbook')), ['a']);
    assert.deepEqual(names(store.ofApplication('other')), []);
    assert.deepEqual(names(store.podsOnNode('node-1')), ['a']);
    assert.deepEqual(names(store.podsOnNode('node-2')), ['b']);
  });
});

describe('applicationOf', () => {
  /** Finds the application of `cm1`; `app1` is deployed by it and the others are given with their owners. */
  const find = (owners: Record<string, string[]>): string => {
    const resources = Object.entries(owners).map(([name, names]) =>
      makeResource(
        makeObject('v1', 'ConfigMap', name, {
          owners: names.map((owner) => ownedBy('v1', 'ConfigMap', owner)),
        }),
        name === 'app1' ? 'app1' : '',
      ),
    );
    const start = resources.find(({ name }) => name === 'cm1');
    return applicationOf(start as Resource, new Map(resources.map((resource) => [resource.key, resource])));
  };

  test('goes from owner to owner', () => {
    assert.equal(find({ cm1: ['app1'], app1: [] }), 'app1');
    assert.equal(find({ cm1: ['cm2'], cm2: ['app1'], app1: [] }), 'app1');
    assert.equal(find({ cm1: ['cm2', 'cm3'], cm2: ['app1'], cm3: ['app1'], app1: [] }), 'app1');
    assert.equal(find({ cm1: ['cm2', 'cm3'], cm2: [], cm3: ['cm2', 'app1'], app1: [] }), 'app1');
    assert.equal(find({ cm1: ['missing'] }), '');
  });

  test('gives up when objects own each other', () => {
    assert.equal(find({ cm1: ['cm2'], cm2: ['cm1'] }), '');
    assert.equal(find({ cm1: ['cm2'], cm2: ['cm3'], cm3: ['cm1'] }), '');
  });
});

/** Random changes to a small cluster in which most owner references lead somewhere. */
function randomSteps(random: Random): Step[] {
  const kinds = [
    ['v1', 'Pod', 'namespaced'],
    ['v1', 'Service', 'namespaced'],
    ['v1', 'Endpoints', 'namespaced'],
    ['v1', 'PersistentVolumeClaim', 'namespaced'],
    ['apps/v1', 'StatefulSet', 'namespaced'],
    ['apps/v1', 'ReplicaSet', 'namespaced'],
    ['extensions/v1beta1', 'ReplicaSet', 'namespaced'],
    ['v1', 'Namespace', 'cluster-scoped'],
    ['rbac.authorization.k8s.io/v1', 'ClusterRole', 'cluster-scoped'],
  ] as const;
  const pick = (
    namespace: string,
  ): { apiVersion: string; kind: string; name: string; uid: string; namespace: string } => {
    const [apiVersion, kind, scope] = random.pick(kinds);
    const place = scope === 'namespaced' ? namespace : '';
    const names =
      kind === 'PersistentVolumeClaim' ? ['data-a-0', 'x-data-a-1', 'data-leaf-0'] : ['a', 'b', 'leaf'];
    const name = random.pick(names);
    return { apiVersion, kind, name, namespace: place, uid: `${kind}-${place}-${name}` };
  };
  return Array.from({ length: 5 + random.int(30) }, () => {
    const { apiVersion, kind, name, namespace, uid } = pick(random.pick(['one', 'two']));
    if (random.chance(0.15)) return { delete: [apiVersion.replace(/\/?[^/]*$/, ''), kind, namespace, name] };
    const owners = Array.from({ length: random.pick([0, 0, 1, 1, 2]) }, () => {
      const owner = pick(namespace);
      return ownedBy(owner.apiVersion, owner.kind, owner.name, random.chance(0.3) ? '' : owner.uid);
    });
    const labels = random.chance(0.15) ? { app: random.pick(['guestbook', 'other']) } : {};
    const rest =
      kind === 'StatefulSet' ? { spec: { volumeClaimTemplates: [{ metadata: { name: 'data' } }] } } : {};
    return {
      set: makeObject(apiVersion, kind, name, { namespace, uid, owners, labels }, rest as KubernetesObject),
    };
  });
}

type Step = { set: KubernetesObject } | { delete: string[] };

/** Everything that the store tells about its objects after some changes. */
function replay(steps: readonly Step[]): unknown[] {
  const store = new ResourceStore();
  for (const step of steps) {
    if ('set' in step) store.set(makeResource(step.set, step.set.metadata?.labels?.app));
    else store.delete(step.delete.join('/'));
  }
  const results = Array.from(store.values(), (resource) => {
    const visits: string[] = [];
    iterateHierarchy(store, [resource.key], ({ key, name }) => {
      visits.push(key);
      return !name.startsWith('leaf');
    });
    const owners = resource.owners.map(({ apiVersion, kind, name, uid }) =>
      [apiVersion, kind, name, uid].join('/'),
    );
    const app = applicationOf(resource, store.inNamespace(resource.namespace));
    return { app, key: resource.key, owners: owners.sort(), visits: visits.sort() };
  });
  return results.sort((a, b) => (a.key < b.key ? -1 : 1));
}

test('random changes lead to the same owners, trees and applications as in the original', () => {
  const random = new Random(SEED);
  const cases = Array.from({ length: process.env.SEED ? 1500 : 150 }, () => randomSteps(random));
  const calls = cases.map((steps) => ({ op: 'hierarchy', p: { steps } }));
  const answers = originalAnswers('cluster/hierarchy', calls, CLUSTER_ORACLE);
  for (const [index, steps] of cases.entries())
    assert.deepEqual(replay(steps), answers[index]?.result, `case ${index}: ${JSON.stringify(steps)}`);
});
