/** Pairing of wanted and live objects; cases of the original's reconcile_test.go and of its known pitfalls. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type KubernetesObject, keyText, nameOf, resourceKeyOf } from '../../src/kube/types.ts';
import { reconcile } from '../../src/sync/reconcile.ts';

const object = (apiVersion: string, kind: string, name: string, metadata = {}): KubernetesObject => ({
  apiVersion,
  kind,
  metadata: { name, ...metadata },
});
const byKey = (...objects: KubernetesObject[]): Map<string, KubernetesObject> =>
  new Map(objects.map((live) => [keyText(resourceKeyOf(live)), live]));
const isNamespaced = (_: string, kind: string): boolean | undefined =>
  kind === 'Unknown' ? undefined : kind !== 'ClusterRole';

test('hooks are kept apart and unsupported ones left out', () => {
  const helmTest = object('v1', 'Pod', 'check', { annotations: { 'helm.sh/hook': 'test' } });
  const hook = object('v1', 'Pod', 'migrate', { annotations: { 'argocd.argoproj.io/hook': 'PreSync' } });
  const result = reconcile([helmTest, hook], new Map(), 'default', isNamespaced);
  assert.deepEqual(result, { resources: [], hooks: [hook] });
});

test('targets find their live object in the namespace of the application, in their own or in none', () => {
  const live = byKey(
    object('v1', 'Pod', 'a', { namespace: 'default', uid: '1' }),
    object('v1', 'Pod', 'b', { namespace: 'other', uid: '2' }),
    object('rbac.authorization.k8s.io/v1', 'ClusterRole', 'c', { uid: '3' }),
    object('example.com/v1', 'Unknown', 'd', { uid: '4' }),
    object('v1', 'Pod', 'orphan', { namespace: 'default', uid: '5' }),
  );
  const targets = [
    object('v1', 'Pod', 'a'),
    object('v1', 'Pod', 'b', { namespace: 'other' }),
    object('rbac.authorization.k8s.io/v1', 'ClusterRole', 'c', { namespace: 'ignored' }),
    object('example.com/v1', 'Unknown', 'd'),
    object('v1', 'Pod', 'new'),
  ];
  const { resources } = reconcile(targets, live, 'default', isNamespaced);
  assert.deepEqual(
    resources.map(({ target, live: found }) => [nameOf(target), found?.metadata?.uid]),
    [
      ['a', '1'],
      ['b', '2'],
      ['c', '3'],
      ['d', '4'],
      ['new', undefined],
      ['', '5'],
    ],
  );
  assert.equal(live.size, 5, 'the live objects are not changed');
});

test('an object served under two groups counts once, under the group that is wanted', () => {
  const shared = { namespace: 'default', uid: '1' };
  const live = byKey(
    object('extensions/v1beta1', 'Deployment', 'web', shared),
    object('apps/v1', 'Deployment', 'web', shared),
  );
  const groups = (targets: KubernetesObject[]): unknown[] =>
    reconcile(targets, live, 'default', isNamespaced).resources.map((resource) => resource.live?.apiVersion);
  assert.deepEqual(groups([object('extensions/v1beta1', 'Deployment', 'web')]), ['extensions/v1beta1']);
  assert.deepEqual(groups([object('apps/v1', 'Deployment', 'web')]), ['apps/v1']);
  assert.equal(groups([]).length, 1);
});

test('live objects without a target always come in the same order', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((name, index) => object('v1', 'Pod', name, { uid: String(index) }));
  for (const live of [byKey(a!, b!, c!), byKey(c!, a!, b!)])
    assert.deepEqual(
      reconcile([], live, 'default', isNamespaced).resources.map((resource) => nameOf(resource.live)),
      ['a', 'b', 'c'],
    );
});
