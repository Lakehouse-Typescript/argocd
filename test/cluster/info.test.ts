import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResourceInfo } from '../../src/cluster/info.ts';
import { detailsOf, isIrrelevantUpdate, manifestHash, mayIgnoreUpdates } from '../../src/cluster/info.ts';
import { COUNTED_RESOURCES } from '../../src/cluster/pod-info.ts';
import { createNormalizer } from '../../src/diff/ignore.ts';
import {
  getObject,
  getString,
  type JsonObject,
  own,
  stringifyJson,
  withoutEmpty,
} from '../../src/json/index.ts';
import { quantityValue } from '../../src/kube/quantity.ts';
import { type KubernetesObject, nameOf } from '../../src/kube/types.ts';
import { parseYamlDocuments } from '../../src/yaml/index.ts';
import { originalAnswers } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { extraObjects } from './support/info-objects.ts';
import { CLUSTER_ORACLE } from './support/k3s.ts';

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'cluster', 'info-objects.yaml');
const CUSTOM_LABELS = ['my-label', 'other-label'];

/** The order of these lists is random in the original. */
const sorted = (list: unknown): unknown =>
  Array.isArray(list) ? list.toSorted((a, b) => (stringifyJson(a) < stringifyJson(b) ? -1 : 1)) : list;

const networking = (info: JsonObject | undefined): unknown =>
  info && withoutEmpty(Object.fromEntries(Object.entries(info).map(([key, value]) => [key, sorted(value)])));

const amounts = (list: unknown): JsonObject =>
  Object.fromEntries(
    COUNTED_RESOURCES.map((name) => {
      const quantity = own(list, name);
      return [name, quantity === undefined ? 0 : Math.ceil(quantityValue(String(quantity)) * 1000 - 1e-6)];
    }),
  );

test('details of objects are those of the original', () => {
  const objects = [
    ...parseYamlDocuments(readFileSync(FIXTURE, 'utf8')),
    ...extraObjects,
  ] as KubernetesObject[];
  const calls = objects.map((object) => ({ op: 'info', p: { object, customLabels: CUSTOM_LABELS } }));
  const problems = originalAnswers('cluster/info', calls, CLUSTER_ORACLE).flatMap(({ result }, index) => {
    const object = objects[index] ?? {};
    const details = detailsOf(object, CUSTOM_LABELS);
    const pod = getObject(result, 'pod');
    const node = getObject(result, 'node');
    const actual = {
      info: details.info ?? [],
      images: sorted(details.images ?? []),
      networking: networking(details.networkingInfo as JsonObject | undefined),
      pod: details.pod,
      node: details.node,
    };
    const expected = {
      info: own(result, 'info') ?? [],
      images: sorted(own(result, 'images') ?? []),
      networking: networking(getObject(result, 'networking')),
      pod: pod && {
        nodeName: getString(pod, 'NodeName'),
        phase: getString(pod, 'Phase'),
        requests: amounts(pod.ResourceRequests),
      },
      node: node && {
        name: getString(node, 'Name'),
        capacity: amounts(node.Capacity),
        systemInfo: node.SystemInfo,
        labels: node.Labels ?? {},
      },
    };
    return differences(actual, expected, `${index} ${object.kind} ${nameOf(object)}`);
  });
  assert.deepEqual(problems, []);
});

test('hashes of manifests leave out ignored fields', () => {
  const normalize = createNormalizer(
    [],
    new Map([
      [
        '*/*',
        {
          HealthLua: '',
          UseOpenLibs: false,
          Actions: '',
          IgnoreDifferences: {
            jsonPointers: ['/metadata/resourceVersion', '/status'],
            jqPathExpressions: null,
            managedFieldsManagers: null,
          },
          IgnoreResourceUpdates: { jsonPointers: null, jqPathExpressions: null, managedFieldsManagers: null },
          KnownTypeFields: null,
        },
      ],
    ]),
  );
  const object = (resourceVersion: string, replicas: number, ready: number): KubernetesObject => ({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'web', resourceVersion },
    spec: { replicas },
    status: { ready },
  });
  const original = object('1', 1, 0);
  const hash = manifestHash(original, normalize);
  assert.equal(manifestHash(object('2', 1, 1), normalize), hash);
  assert.notEqual(manifestHash(object('2', 2, 1), normalize), hash);
  assert.deepEqual(original, object('1', 1, 0), 'the object must not change');
});

// Test_skipResourceUpdate of controller/cache/cache_test.go
test('updates are irrelevant only when neither the health nor the hash changed', () => {
  const info = (status: string | undefined, hash: string | undefined, message = ''): ResourceInfo => ({
    appName: '',
    info: undefined,
    images: undefined,
    networkingInfo: undefined,
    pod: undefined,
    node: undefined,
    health: status === undefined ? undefined : { status: status as 'Healthy', message },
    manifestHash: hash,
  });
  const cases: [string, ResourceInfo, ResourceInfo, boolean][] = [
    ['no hashes', info(undefined, undefined), info(undefined, undefined), false],
    ['no hash before', info(undefined, undefined), info(undefined, 'hash'), false],
    ['no hash after', info(undefined, 'hash'), info(undefined, undefined), false],
    ['same hash', info(undefined, 'hash'), info(undefined, 'hash'), true],
    ['different hash', info(undefined, 'hash1'), info(undefined, 'hash2'), false],
    ['no health before', info(undefined, 'hash'), info('Healthy', 'hash'), false],
    ['no health after', info('Healthy', 'hash'), info(undefined, 'hash'), false],
    ['same health', info('Healthy', 'hash', 'same'), info('Healthy', 'hash', 'same'), true],
    ['different message', info('Healthy', 'hash', 'one'), info('Healthy', 'hash', 'two'), true],
    ['different status', info('Healthy', 'hash'), info('Degraded', 'hash'), false],
  ];
  for (const [name, before, after, expected] of cases)
    assert.equal(isIrrelevantUpdate(before, after), expected, name);
});

// TestShouldHashManifest of controller/cache/cache_test.go
test('only objects of applications and those that ask for it are hashed', () => {
  const object = (apiVersion: string, kind: string, annotation?: string): object => ({
    apiVersion,
    kind,
    metadata: {
      annotations:
        annotation === undefined ? {} : { 'argocd.argoproj.io/ignore-resource-updates': annotation },
    },
  });
  assert.equal(mayIgnoreUpdates(object('v1', 'Pod'), 'guestbook'), true);
  assert.equal(mayIgnoreUpdates(object('argoproj.io/v1alpha1', 'Application'), ''), true);
  assert.equal(mayIgnoreUpdates(object('v1', 'Pod'), ''), false);
  assert.equal(mayIgnoreUpdates(object('v1', 'Pod', 'true'), ''), true);
  assert.equal(mayIgnoreUpdates(object('v1', 'Pod', 'false'), ''), false);
  assert.equal(mayIgnoreUpdates(object('v1', 'Pod', 'something'), ''), false);
});
