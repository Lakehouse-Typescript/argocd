/** Kubernetes events with the rules of the event recorder of client-go, and the messages for missing objects. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClusterEvents } from '../../src/applicationset/controller/events.ts';
import { objectReader } from '../../src/applicationset/kubernetes.ts';
import { decode } from '../../src/applicationset/schema.ts';
import { getArray, getNumber, getString } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeKubernetes } from './fake-kubernetes.ts';
import { appSet } from './scenarios.ts';

const EVENT = { group: '', version: 'v1', name: 'events' };
const set = decode(appSet({ generators: [] }), 'ApplicationSet');

function recorder() {
  const kube = new FakeKubernetes();
  const clock = { now: Date.parse('2024-01-01T00:00:00Z') };
  const events = new ClusterEvents(kube, silentLogger, () => clock.now);
  const read = async (): Promise<[message: string, count: number][]> => {
    await events.close();
    const { items } = await kube.list(EVENT, { namespace: 'argocd' });
    return items.map((item) => [getString(item, 'message') ?? '', getNumber(item, 'count') ?? 0]);
  };
  return { kube, clock, events, read };
}

test('an event', async () => {
  const { kube, events } = recorder();
  events.record(set, 'created', 'Created Application "guestbook"');
  await events.close();
  const { items } = await kube.list(EVENT, { namespace: 'argocd' });
  const [{ metadata, ...event } = {}] = getArray({ items }, 'items') as Record<string, unknown>[];
  assert.match(getString(metadata, 'name') ?? '', /^guestbook\.[0-9a-f]{16}$/);
  assert.deepEqual(event, {
    apiVersion: 'v1',
    kind: 'Event',
    involvedObject: {
      kind: 'ApplicationSet',
      namespace: 'argocd',
      name: 'guestbook',
      uid: 'guestbook-uid',
      apiVersion: 'argoproj.io/v1alpha1',
      resourceVersion: '',
    },
    reason: 'created',
    message: 'Created Application "guestbook"',
    source: { component: 'applicationset-controller' },
    reportingComponent: 'applicationset-controller',
    firstTimestamp: '2024-01-01T00:00:00Z',
    lastTimestamp: '2024-01-01T00:00:00Z',
    count: 1,
    type: 'Normal',
  });
});

test('the same event again is counted', async () => {
  const { events, read, kube, clock } = recorder();
  for (let i = 0; i < 3; i++) {
    events.record(set, 'updated', 'one');
    clock.now += 1000;
  }
  events.record(set, 'updated', 'two');
  assert.deepEqual(await read(), [
    ['one', 3],
    ['two', 1],
  ]);
  const { items } = await kube.list(EVENT, { namespace: 'argocd' });
  assert.equal(items[0]?.['firstTimestamp'], '2024-01-01T00:00:00Z');
  assert.equal(items[0]?.['lastTimestamp'], '2024-01-01T00:00:02Z');
});

test('many similar events become one', async () => {
  const { events, read } = recorder();
  for (let i = 1; i <= 12; i++) events.record(set, 'created', `message ${i}`);
  const written = await read();
  assert.equal(written.length, 10);
  assert.deepEqual(written.at(-1), ['(combined from similar events): message 12', 3]);
});

test('there is a limit, which recovers slowly', async () => {
  const { events, read, clock } = recorder();
  for (let i = 0; i < 40; i++) events.record(set, 'updated', 'one');
  assert.deepEqual(await read(), [['one', 25]]);
  clock.now += 300_000;
  events.record(set, 'updated', 'one');
  events.record(set, 'updated', 'one');
  assert.deepEqual(await read(), [['one', 41]]);
});

test('an event that the cluster has forgotten is written again', async () => {
  const { events, read, kube } = recorder();
  events.record(set, 'updated', 'one');
  await read();
  const { items } = await kube.list(EVENT, { namespace: 'argocd' });
  await kube.delete(EVENT, items[0]?.metadata?.name ?? '', { namespace: 'argocd' });
  events.record(set, 'updated', 'one');
  assert.deepEqual(await read(), [['one', 2]]);
});

test('trouble with events is no trouble for the controller', async () => {
  const { events, read, kube } = recorder();
  kube.onRequest = () => {
    throw new Error('no events today');
  };
  events.record(set, 'updated', 'one');
  await events.close();
  kube.onRequest = () => {};
  assert.deepEqual(await read(), []);
});

test('missing objects have the messages of the API server or of the cache of the controller', async () => {
  const kube = new FakeKubernetes();
  const messages = [
    ['Secret', 'secrets "x" not found', 'Secret "x" not found'],
    ['ConfigMap', 'configmaps "x" not found', 'ConfigMap "x" not found'],
    ['AppProject', 'appprojects.argoproj.io "x" not found', 'AppProject.argoproj.io "x" not found'],
  ] as const;
  for (const [kind, server, cache] of messages) {
    await assert.rejects(objectReader(kube, false).get(kind, 'argocd', 'x'), { message: server });
    await assert.rejects(objectReader(kube, true).get(kind, 'argocd', 'x'), { message: cache });
  }
});
