/** Which changes wake the controller, compared with the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApplicationSet } from '../../src/api/types.ts';
import {
  appSetsToWake,
  dependsOnClusters,
  isApplicationChangeRelevant,
  isAppSetChangeRelevant,
} from '../../src/applicationset/controller/triggers.ts';
import { decode } from '../../src/applicationset/schema.ts';
import { isObject } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import { Random, SEED } from '../support/conformance.ts';
import { appSet, askOriginal, live, template } from './scenarios.ts';

const T1 = '2024-01-01T00:00:00Z';
const T2 = '2024-01-01T00:01:00Z';
const REFRESH = 'argocd.argoproj.io/application-set-refresh';

/** Values for paths of an object; `undefined` leaves the field out. */
type Choices = Record<string, readonly unknown[]>;

const METADATA: Choices = {
  'metadata.labels': [undefined, {}, { a: '1' }, { a: '2' }, { a: '1', b: '2' }],
  'metadata.finalizers': [undefined, [], ['x'], ['y'], ['x', 'y']],
  'metadata.resourceVersion': ['1', '2'],
  'metadata.generation': [undefined, 1, 2],
};

const APPLICATION: Choices = {
  ...METADATA,
  'metadata.annotations': [undefined, {}, { a: '1' }, { a: '2' }],
  'metadata.deletionTimestamp': [undefined, T1],
  'spec.project': ['default', 'other'],
  'spec.destination.name': [undefined, '', 'x'],
  'spec.syncPolicy': [undefined, {}, { automated: {} }, { automated: { prune: true } }],
  'spec.source.helm': [undefined, {}, { valuesObject: { a: 1 } }, { valuesObject: { a: 2 } }],
  'status.health.status': [undefined, 'Healthy', 'Degraded'],
  'status.health.message': [undefined, 'x'],
  'status.sync.status': [undefined, 'Synced', 'OutOfSync'],
  'status.sync.revision': [undefined, 'abc'],
  'status.reconciledAt': [undefined, T1, T2],
  'status.operationState': [
    undefined,
    { phase: 'Running', startedAt: T1, operation: {} },
    { phase: 'Succeeded', startedAt: T1, operation: {} },
    { phase: 'Running', startedAt: T2, operation: {} },
    { phase: 'Running', startedAt: T1, message: 'x', operation: {} },
  ],
};

const waiting = { application: 'a', status: 'Waiting', message: '', step: '1', targetRevisions: ['x'] };
const APPLICATION_SET: Choices = {
  ...METADATA,
  'metadata.annotations': [undefined, {}, { a: '1' }, { [REFRESH]: 'true' }, { a: '1', [REFRESH]: 'true' }],
  'metadata.deletionTimestamp': [undefined, T1, T2],
  'spec.goTemplate': [undefined, true],
  'spec.syncPolicy': [undefined, {}, { preserveResourcesOnDeletion: true }],
  'spec.generators': [[], [{ list: { elements: [{ a: 1 }] } }], [{ list: { elements: [{ a: 2 }] } }]],
  'status.applicationStatus': [
    undefined,
    [],
    [waiting],
    [{ ...waiting, lastTransitionTime: T1 }],
    [{ ...waiting, status: 'Healthy' }],
    [{ ...waiting, targetRevisions: ['y'] }],
  ],
  'status.resources': [undefined, [{ name: 'a' }]],
  'status.conditions': [undefined, [{ type: 'ErrorOccurred', status: 'True', reason: 'x', message: 'y' }]],
};

function setPath(object: object, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop() ?? '';
  let target: Record<string, unknown> = object as Record<string, unknown>;
  for (const key of keys) {
    const next = target[key];
    target = isObject(next) ? next : ((target[key] = {}) as Record<string, unknown>);
  }
  if (value === undefined) delete target[last];
  else target[last] = value;
}

/** Pairs that differ in one field, for all fields, and pairs that differ in a few. */
function pairs(make: () => KubernetesObject, choices: Choices, random: Random): [object, object][] {
  const result: [object, object][] = [];
  for (const [path, values] of Object.entries(choices))
    for (const before of values)
      for (const after of values) {
        const [old, now] = [make(), make()];
        setPath(old, path, before);
        setPath(now, path, after);
        result.push([old, now]);
      }
  for (let i = 0; i < 300; i++) {
    const [old, now] = [make(), make()];
    for (const [path, values] of Object.entries(choices)) {
      const value = random.pick(values);
      setPath(old, path, value);
      setPath(now, path, random.chance(0.08) ? random.pick(values) : value);
    }
    result.push([old, now]);
  }
  return result;
}

const cases = (list: [object, object][]): { old: object; new: object; progressive: boolean }[] =>
  list.flatMap(([old, now]) => [true, false].map((progressive) => ({ old, new: now, progressive })));

test('changes of Applications', () => {
  const inputs = cases(pairs(() => live('a'), APPLICATION, new Random(SEED)));
  const answers = askOriginal(
    'application-changes',
    inputs.map((p) => ({ op: 'requeueForApplication', p })),
  );
  for (const [index, { old, new: now, progressive }] of inputs.entries()) {
    const actual = isApplicationChangeRelevant(
      decode(old, 'Application'),
      decode(now, 'Application'),
      progressive,
    );
    assert.equal(actual, answers[index]?.result, JSON.stringify(inputs[index]));
  }
});

test('changes of ApplicationSets', () => {
  const make = (): KubernetesObject => appSet({ generators: [], template: template('a') });
  const inputs = cases(pairs(make, APPLICATION_SET, new Random(SEED)));
  const answers = askOriginal(
    'application-set-changes',
    inputs.map((p) => ({ op: 'requeueForApplicationSet', p })),
  );
  for (const [index, { old, new: now, progressive }] of inputs.entries()) {
    const actual = isAppSetChangeRelevant(
      decode(old, 'ApplicationSet'),
      decode(now, 'ApplicationSet'),
      progressive,
    );
    assert.equal(actual, answers[index]?.result, JSON.stringify(inputs[index]));
  }
});

test('finds the owners of a changed Application', () => {
  const owned = (kind: string, apiVersion: string, controller = true): object => ({
    metadata: { ownerReferences: [{ apiVersion, kind, name: 'x', uid: '1', controller }] },
  });
  const read = (existing: object, spec: object = {}): ReturnType<typeof decode<'Application'>> =>
    decode(live('a', { ...existing, spec }), 'Application');
  const wake = (before: object | undefined, after: object | undefined): string[] => [
    ...appSetsToWake(
      {
        before: before && read(before),
        after: after && read(after, { project: 'changed' }),
      },
      false,
    ),
  ];
  const [mine, other] = [{}, owned('ApplicationSet', 'argoproj.io/v1alpha1')];
  assert.deepEqual(wake(mine, mine), ['argocd/guestbook']);
  assert.deepEqual(wake(mine, other).sort(), ['argocd/guestbook', 'argocd/x']);
  assert.deepEqual(wake(undefined, mine), [], 'the controller creates Applications itself');
  assert.deepEqual(wake(mine, undefined), ['argocd/guestbook']);
  assert.deepEqual(wake(owned('ApplicationSet', 'argoproj.io/v1beta1'), undefined), ['argocd/x']);
  assert.deepEqual(wake(owned('ApplicationSet', 'example.com/v1'), undefined), []);
  assert.deepEqual(wake(owned('Deployment', 'argoproj.io/v1alpha1'), undefined), []);
  assert.deepEqual(wake(owned('ApplicationSet', 'argoproj.io/v1alpha1', false), undefined), []);
  assert.deepEqual(wake({ metadata: { ownerReferences: null } }, undefined), []);
});

test('finds cluster generators', () => {
  const list = { list: { elements: [{}] } };
  const clusters = { clusters: {} };
  const matrix = (...generators: object[]): object => ({ matrix: { generators } });
  const merge = (...generators: object[]): object => ({ merge: { mergeKeys: ['a'], generators } });
  const depends = (...generators: object[]): boolean =>
    dependsOnClusters(
      decode(appSet({ generators, template: template('a') }), 'ApplicationSet') as ApplicationSet,
      silentLogger,
    );
  assert.equal(depends(), false);
  assert.equal(depends(clusters), true);
  assert.equal(depends(list), false);
  assert.equal(depends(list, list, clusters), true);
  assert.equal(depends(matrix(list, clusters)), true);
  assert.equal(depends(matrix(list, list)), false);
  assert.equal(depends(matrix(list, matrix(list, clusters))), true);
  assert.equal(depends(matrix(list, matrix(list, list))), false);
  assert.equal(depends(merge(clusters, list)), true);
  assert.equal(depends(merge(list, merge(list, clusters))), true);
  assert.equal(depends(merge(list, merge(list, list))), false);
  assert.equal(depends({ matrix: { generators: [list, { matrix: [] }] } }), false, 'cannot be read');
  assert.equal(depends({ matrix: { generators: [{ matrix: [] }] } }, clusters), true);
});
