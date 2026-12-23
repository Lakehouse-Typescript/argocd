/** Several replicas that share a lease. The rules are those of client-go. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LeaderElection } from '../../src/applicationset/controller/leader-election.ts';
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import { getNumber, getObject, getString } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeKubernetes } from './fake-kubernetes.ts';

const LEASES = { group: 'coordination.k8s.io', version: 'v1', name: 'leases' };
const NAME = '58ac56fa.applicationsets.argoproj.io';
const IN_ARGOCD = { namespace: 'argocd' };

/** The lease then lasts 300 ms, and its leader renews it every 40 ms. */
const SPEED = 50;

const leaseOf = (kube: FakeKubernetes): KubernetesObject => kube.all('leases')[0] ?? {};

interface Replica {
  election: LeaderElection;
  /** Times at which it began and ended to work. */
  log: string[];
  stop: AbortController;
  done: Promise<unknown>;
}

function start(kube: FakeKubernetes, log: string[] = [], name = 'a'): Replica {
  const election = new LeaderElection({ kube, namespace: 'argocd', logger: silentLogger, speed: SPEED });
  const stop = new AbortController();
  const work = async (signal: AbortSignal): Promise<void> => {
    log.push(`${name} begins`);
    await sleep(60_000, undefined, { signal }).catch(() => undefined);
    log.push(`${name} ends`);
  };
  const done = election.lead(work, stop.signal).catch((error: unknown) => error);
  return { election, log, stop, done };
}

async function until(isTrue: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !isTrue(); i++) await sleep(2);
  assert.ok(isTrue());
}

test('one replica works at a time', async () => {
  const kube = new FakeKubernetes([]);
  const log: string[] = [];
  const a = start(kube, log, 'a');
  await until(() => log.length === 1);
  const b = start(kube, log, 'b');
  try {
    const { metadata, spec, apiVersion, kind } = leaseOf(kube);
    assert.deepEqual([apiVersion, kind, metadata?.name], ['coordination.k8s.io/v1', 'Lease', NAME]);
    const { renewTime, acquireTime, ...rest } = spec as Record<string, unknown>;
    assert.deepEqual(rest, {
      holderIdentity: a.election.identity,
      leaseDurationSeconds: 15,
      leaseTransitions: 0,
    });
    assert.match(String(acquireTime), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    await until(() => getString(leaseOf(kube), 'spec', 'renewTime') !== renewTime);
    assert.equal(getString(leaseOf(kube), 'spec', 'acquireTime'), acquireTime);

    // Longer than a lease lasts.
    await sleep(500);
    assert.deepEqual(log, ['a begins']);
    assert.deepEqual([a.election.isLeader, b.election.isLeader], [true, false]);

    a.stop.abort();
    assert.equal(await a.done, undefined);
    await until(() => log.length === 3);
    assert.deepEqual(log, ['a begins', 'a ends', 'b begins']);
    assert.equal(getString(leaseOf(kube), 'spec', 'holderIdentity'), b.election.identity);
    assert.equal(getNumber(leaseOf(kube), 'spec', 'leaseTransitions'), 1);
  } finally {
    a.stop.abort();
    b.stop.abort();
    await Promise.all([a.done, b.done]);
  }
});

test('takes a lease that nobody holds', async () => {
  const kube = new FakeKubernetes([]);
  const spec = { holderIdentity: '', leaseDurationSeconds: 1, leaseTransitions: 4 };
  const metadata = { name: NAME, namespace: 'argocd', labels: { app: 'guestbook' } };
  kube.put({ apiVersion: 'coordination.k8s.io/v1', kind: 'Lease', metadata, spec });
  const { log, stop, done } = start(kube);
  await until(() => log.length === 1);
  stop.abort();
  await done;
  assert.equal(getNumber(leaseOf(kube), 'spec', 'leaseTransitions'), 5);
  assert.deepEqual(getObject(leaseOf(kube), 'metadata', 'labels'), { app: 'guestbook' });
});

test('stops when it cannot renew the lease', async () => {
  const kube = new FakeKubernetes([]);
  const { log, done } = start(kube);
  await until(() => log.length === 1);
  const begin = performance.now();
  kube.onRequest = () => {
    throw new KubernetesApiError('no connection', 500, 'InternalError');
  };
  const error = await done;
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'leader election lost');
  assert.deepEqual(log, ['a begins', 'a ends']);
  const took = performance.now() - begin;
  // Others may work 300 ms after the last renewal.
  assert.ok(took > 100 && took < 290, `${took} ms`);
});

test('stops when somebody else has the lease', async () => {
  const kube = new FakeKubernetes([]);
  const { log, done } = start(kube);
  await until(() => log.length === 1);
  const lease = leaseOf(kube);
  const { resourceVersion: _, ...metadata } = lease.metadata ?? {};
  const spec = { ...getObject(lease, 'spec'), holderIdentity: 'other' };
  await kube.update(LEASES, { ...lease, metadata, spec });
  assert.match(String(await done), /leader election lost/);
  assert.equal(getString(leaseOf(kube), 'spec', 'holderIdentity'), 'other');
});

test('goes on when the lease is edited, deleted or not available for a moment', async () => {
  const kube = new FakeKubernetes([]);
  const { log, stop, done, election } = start(kube);
  await until(() => log.length === 1);
  await kube.patch(LEASES, NAME, 'merge', { metadata: { labels: { app: 'guestbook' } } }, IN_ARGOCD);
  await sleep(100);
  await kube.delete(LEASES, NAME, IN_ARGOCD);
  await until(() => kube.all('leases').length === 1);
  let failures = 0;
  kube.onRequest = () => {
    if (failures++ < 2) throw new KubernetesApiError('no connection', 500, 'InternalError');
  };
  await until(() => failures > 4);
  assert.deepEqual(log, ['a begins']);
  assert.equal(election.isLeader, true);
  stop.abort();
  assert.equal(await done, undefined);
});

test('passes on errors of the work', async () => {
  const kube = new FakeKubernetes([]);
  const election = new LeaderElection({ kube, namespace: 'argocd', logger: silentLogger, speed: SPEED });
  const work = async (): Promise<void> => {
    throw new Error('broken');
  };
  await assert.rejects(election.lead(work, new AbortController().signal), /broken/);
});
