/** Built-in health checks compared with the original's, on its own test data and on random statuses. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isWorseHealth, resourceHealth, resourceHealthOrUnknown } from '../../src/health/index.ts';
import { cloneJson, isObject, type JsonObject } from '../../src/json/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const DATA = join(import.meta.dirname, '../fixtures/health');
const objects = readdirSync(DATA)
  .filter((name) => name.endsWith('.yaml'))
  .map((name) => ({ name, object: parseYaml(readFileSync(join(DATA, name), 'utf8')) as JsonObject }));

const REASONS = [
  '',
  'CrashLoopBackOff',
  'ErrImagePull',
  'ImagePullBackOff',
  'RunContainerError',
  'OOMKilled',
];
const HPA_REASONS = ['FailedGetScale', 'InvalidSelector', 'FailedGetResourceMetric', 'ValidMetricFound'];
const REPLACEMENTS: Record<string, readonly unknown[]> = {
  reason: [...REASONS, ...HPA_REASONS, 'ProgressDeadlineExceeded'],
  phase: ['Pending', 'Running', 'Succeeded', 'Failed', 'Bound', 'Lost', 'Other'],
  status: ['True', 'False', 'Unknown'],
  restartPolicy: ['Always', 'Never', 'OnFailure'],
  message: ['', 'text'],
  finalizers: [['argocd.argoproj.io/hook-finalizer'], ['example.com/a', 'example.com/b'], []],
  paused: [true, false],
};
const CONDITIONS = ['Failed', 'Complete', 'Suspended', 'Available', 'Ready', 'Progressing', 'ReplicaFailure'];

/** Changes fields that health checks look at; everything keeps its type, as in a real cluster. */
function mutate(random: Random, value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => mutate(random, item));
    if (items.length > 0 && random.chance(0.1)) items.push(mutate(random, cloneJson(random.pick(value))));
    return random.chance(0.05) ? [] : items;
  }
  if (!isObject(value)) return value;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    const choices = isObject(item) ? undefined : REPLACEMENTS[key];
    if (choices !== undefined && random.chance(0.3)) result[key] = random.pick(choices);
    else if (key === 'type' && random.chance(0.15)) result[key] = random.pick(CONDITIONS);
    else if (typeof item === 'number' && random.chance(0.3)) result[key] = random.int(4);
    else if (
      isObject(item) ||
      Array.isArray(item) ||
      key === 'apiVersion' ||
      key === 'kind' ||
      key === 'name'
    )
      result[key] = mutate(random, item);
    else if (!random.chance(0.08)) result[key] = item;
  }
  return result;
}

test('health agrees with the original', () => {
  const random = new Random(SEED);
  const cases = objects.map(({ object }) => object);
  for (let i = 0; i < 6000; i++) {
    const object = mutate(random, random.pick(objects).object) as JsonObject;
    const metadata: JsonObject = isObject(object.metadata) ? object.metadata : {};
    object.metadata = metadata;
    if (random.chance(0.05)) metadata.deletionTimestamp = '2020-01-01T00:00:00Z';
    if (random.chance(0.1)) metadata.annotations = { 'argocd.argoproj.io/ignore-restart-policy': 'true' };
    if (random.chance(0.02)) object.apiVersion = 'apps/v1beta1';
    cases.push(object);
  }
  const answers = originalAnswers(
    'health/built-in',
    cases.map((p) => ({ op: 'health', p })),
  );
  answers.forEach((answer, index) => {
    const object = cases[index]!;
    let actual: unknown;
    try {
      const health = resourceHealth(object);
      actual = {
        result: health && { status: health.status, ...(health.message && { message: health.message }) },
      };
    } catch (error) {
      actual = { error: (error as Error).message };
    }
    const expected =
      answer.error === undefined ? { result: answer.result ?? undefined } : { error: answer.error };
    assert.deepEqual(actual, expected, JSON.stringify(object));
  });
});

test('missing metrics are tolerated for two minutes', () => {
  const autoscaler = (ageSeconds: number): JsonObject => ({
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: { name: 'web' },
    status: {
      conditions: [
        {
          type: 'ScalingActive',
          status: 'False',
          reason: 'FailedGetResourceMetric',
          message: 'no metrics',
          lastTransitionTime: new Date(Date.now() - ageSeconds * 1000).toISOString(),
        },
      ],
    },
  });
  assert.deepEqual(resourceHealth(autoscaler(10)), { status: 'Progressing', message: 'no metrics' });
  assert.deepEqual(resourceHealth(autoscaler(130)), { status: 'Degraded', message: 'no metrics' });
});

test('custom checks replace the built-in ones', () => {
  const pod: JsonObject = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web', namespace: 'default' } };
  const terminating = { ...pod, metadata: { name: 'web', deletionTimestamp: '2020-01-01T00:00:00Z' } };
  const custom = { status: 'Suspended', message: 'paused', deletionMessage: 'draining' } as const;

  assert.equal(resourceHealth(pod, () => custom)?.message, 'paused');
  assert.equal(resourceHealth(pod, () => undefined)?.status, 'Unknown');
  assert.deepEqual(
    resourceHealth(terminating, () => custom),
    { status: 'Suspended', message: 'draining' },
  );
  const failing = (): never => {
    throw new Error('boom');
  };
  assert.throws(() => resourceHealth(pod, failing), {
    code: 'LUA_FAILED',
    message: 'failed to get resource health for default/web: boom',
  });
  assert.deepEqual(resourceHealthOrUnknown(pod, failing), { status: 'Unknown', message: 'boom' });
});

test('statuses are ordered from healthy to unknown', () => {
  assert.ok(isWorseHealth('Healthy', 'Suspended'));
  assert.ok(isWorseHealth('Missing', 'Degraded'));
  assert.ok(!isWorseHealth('Unknown', 'Degraded'));
  assert.ok(!isWorseHealth('Healthy', 'nonsense'));
});
