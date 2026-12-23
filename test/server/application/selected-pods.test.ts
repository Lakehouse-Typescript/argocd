/** Which pods a request for logs means: the cases of `TestLogsGetSelectedPod` and `…WithCyclicParentRefs`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResourceNode } from '../../../src/api/types.ts';
import { selectedPods } from '../../../src/server/application/pod-logs.ts';

type Reference = Required<Pick<ResourceNode, 'group' | 'kind' | 'namespace' | 'name'>> & { uid?: string };

const reference = (group: string, kind: string, name: string): Reference => ({
  ...{ group, kind, namespace: 'ns', name },
  uid: `uid-of-${name}`,
});
const node = (self: Reference, ...parentRefs: Reference[]): ResourceNode => ({ ...self, parentRefs });
const select = (nodes: ResourceNode[], group?: string, kind?: string, resourceName?: string) =>
  selectedPods(
    { nodes },
    {
      ...(group !== undefined && { group }),
      ...(kind !== undefined && { kind }),
      ...(resourceName !== undefined && { resourceName }),
    },
  ).map(({ name }) => name);

test('pods of a resource', () => {
  const deployment = reference('', 'Deployment', 'deployment');
  const replicaSet = reference('', 'ReplicaSet', 'rs');
  const nodes = [
    node(deployment),
    node(replicaSet, deployment),
    node(reference('', 'Pod', 'podrs'), replicaSet),
    node(reference('', 'Pod', 'pod')),
  ];
  assert.deepEqual(select(nodes), ['podrs', 'pod']);
  assert.deepEqual(select(nodes, '', 'ReplicaSet', 'rs'), ['podrs']);
  assert.deepEqual(select(nodes, '', 'Deployment', 'deployment'), ['podrs']);
  assert.deepEqual(select(nodes, '', 'Service', 'service'), []);
});

test('a resource that owns itself', () => {
  const widget = reference('example.com', 'Widget', 'widget');
  const deployment = reference('apps', 'Deployment', 'deploy');
  const pod = reference('', 'Pod', 'pod');
  const nodes = [node(widget, widget), node(deployment, widget), node(pod, deployment)];
  assert.deepEqual(select(nodes, '', 'Pod', 'some-other-pod'), []);
  assert.deepEqual(select(nodes, 'example.com', 'Widget', 'widget'), ['pod']);
  assert.deepEqual(select(nodes, 'apps', 'Deployment', 'deploy'), ['pod']);
  assert.deepEqual(select(nodes, '', 'Pod', 'pod'), ['pod']);
});

test('resources that own each other', () => {
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((kind) => reference('example.com', kind, kind.toLowerCase()));
  assert.ok(a && b && c && d);
  const pair = [node(a, b), node(b, a), node(reference('', 'Pod', 'pod'), b)];
  assert.deepEqual(select(pair, '', 'Service', 'svc'), []);
  assert.deepEqual(select(pair, 'example.com', 'A', 'a'), ['pod']);

  const reachedThroughCycle = [
    node(reference('', 'Pod', 'pod-a'), a),
    node(reference('', 'Pod', 'pod-d'), d),
    node(a, d, c),
    node(c),
    node(d, a),
  ];
  assert.deepEqual(select(reachedThroughCycle, 'example.com', 'C', 'c'), ['pod-a', 'pod-d']);
});

test('parents without UID stay apart', () => {
  const { uid: _x, ...x } = reference('apps', 'Deployment', 'x');
  const { uid: _y, ...y } = reference('apps', 'Deployment', 'y');
  const nodes = [
    node(x),
    node(y),
    node(reference('', 'Pod', 'pod-x'), x),
    node(reference('', 'Pod', 'pod-y'), y),
  ];
  assert.deepEqual(select(nodes, 'apps', 'Deployment', 'x'), ['pod-x']);
});

test('a chain of owners that is very long', () => {
  const chain = Array.from({ length: 50_000 }, (_, index) => reference('', 'Link', String(index)));
  const nodes = chain.map((link, index) => node(link, ...chain.slice(Math.max(index - 1, 0), index)));
  const last = chain.at(-1);
  assert.ok(last);
  nodes.push(node(reference('', 'Pod', 'pod'), last));
  assert.deepEqual(select(nodes, '', 'Link', '0'), ['pod']);
});
