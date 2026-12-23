import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ResourceIgnoreDifferences, ResourceOverride } from '../../src/api/types.ts';
import { annotatedIgnores, createNormalizer, trustedManagers } from '../../src/diff/ignore.ts';
import { cloneJson, equalJson, isObject, type JsonObject } from '../../src/json/index.ts';
import { escapePointerToken } from '../../src/json/patch.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { randomObject } from '../support/kube-generator.ts';

const random = new Random(SEED);

type Overrides = Record<string, Partial<ResourceOverride>>;
type Case = { object: JsonObject; ignores: ResourceIgnoreDifferences[]; overrides: Overrides };

const asMap = (overrides: Overrides): Map<string, ResourceOverride> =>
  new Map(Object.entries(overrides) as [string, ResourceOverride][]);

/** Every place in the object, as reference tokens. */
function places(value: unknown, path: string[] = []): string[][] {
  if (Array.isArray(value)) return value.flatMap((item, i) => places2(item, [...path, String(i)]));
  if (isObject(value)) return Object.keys(value).flatMap((key) => places2(value[key], [...path, key]));
  return [];
}
const places2 = (value: unknown, path: string[]): string[][] => [path, ...places(value, path)];

const jqPath = (path: readonly string[]): string =>
  path.map((token) => (/^\d+$/.test(token) ? `[${random.pick([token, ''])}]` : `["${token}"]`)).join('') ||
  '.';

function randomPointer(object: JsonObject): string {
  const path = random.pick(places(object));
  if (random.chance(0.1))
    return random.pick(['', 'spec', 'x/spec', '/', '/spec/none', '/metadata/labels/a~1b', '/kind']);
  return `/${path.map((token) => (random.chance(0.05) ? random.pick(['-1', '+0', '99', 'x']) : escapePointerToken(token))).join('/')}`;
}

function randomJq(object: JsonObject): string {
  const path = `.${jqPath(random.pick(places(object)))}`;
  return random.pick([
    path,
    path,
    `${path}?`,
    `.spec.template.spec.containers[] | select(.name == "a")`,
    `${path}, .metadata.labels`,
    '.metadata.annotations | keys[]',
    '.. | select(type == "string")?',
    '.',
    '.metadata.labels["app"], .metadata.labels["b"]',
  ]);
}

function randomCase(): Case {
  const [apiVersion, kind] = random.pick([
    ['apps/v1', 'Deployment'],
    ['v1', 'Service'],
    ['v1', 'ConfigMap'],
    ['batch/v1', 'Job'],
    ['argoproj.io/v1alpha1', 'Rollout'],
    ['example.com/v1', 'Widget'],
  ] as const);
  const custom = kind === 'Rollout' || kind === 'Widget';
  const object = {
    ...(custom ? randomObject(random, 'apps/v1', 'Deployment') : randomObject(random, apiVersion, kind)),
    apiVersion,
    kind,
  };
  const group = apiVersion.includes('/') ? apiVersion.split('/')[0]! : '';
  const ignores = Array.from(
    { length: random.int(3) },
    (): ResourceIgnoreDifferences => ({
      group: random.pick([group, group, '*', '', 'app*']),
      kind: random.pick([kind, kind, '*', 'Deploy*']),
      ...(random.chance(0.2) ? { name: random.pick(['web', 'x']) } : {}),
      ...(random.chance(0.6) ? { jsonPointers: [randomPointer(object), randomPointer(object)] } : {}),
      ...(random.chance(0.4) ? { jqPathExpressions: [randomJq(object)] } : {}),
    }),
  );
  const overrides: Overrides = {};
  const key = random.pick([group === '' ? kind : `${group}/${kind}`, '*/*', 'a/b/c', `/${kind}`]);
  if (random.chance(0.5)) {
    overrides[key] = {
      IgnoreDifferences: {
        jsonPointers: [randomPointer(object)],
        jqPathExpressions: random.chance(0.3) ? [randomJq(object)] : [],
        managedFieldsManagers: null,
      },
      KnownTypeFields: random.chance(0.5)
        ? [
            random.pick([
              { field: 'spec.template.spec', type: 'core/v1/PodSpec' },
              { field: 'spec.template.spec.containers', type: 'core/v1/Container' },
              { field: 'spec.template.spec.containers.resources.limits', type: 'core/v1/ResourceList' },
              { field: 'spec.template.spec.containers.resources.limits.cpu', type: 'core/Quantity' },
              { field: 'spec.template.spec.volumes', type: 'core/v1/Volume' },
              { field: 'spec.minReadySeconds', type: 'core/Quantity' },
              { field: 'spec.none', type: 'core/v1/VolumeSource' },
              { field: 'metadata.name', type: 'meta/v1/Duration' },
              { field: 'spec', type: 'core/v1/None' },
            ]),
          ]
        : [],
    };
  }
  return { object, ignores, overrides };
}

const cases: Case[] = Array.from({ length: 4000 }, randomCase);

describe('ignored differences', () => {
  it('removes the same fields as the original', () => {
    const calls = cases.map((p) => ({ op: 'normalize', p }));
    const answers = originalAnswers('diff/ignore', calls, '/opt/oracle/bin/oracle-ctrl');
    let failures = 0;
    for (const [i, { object, ignores, overrides }] of cases.entries()) {
      const answer = answers[i]!;
      let actual: unknown;
      try {
        actual = createNormalizer(ignores, asMap(overrides))(cloneJson(object));
      } catch (error) {
        assert.ok(answer.error, `the original accepts ${JSON.stringify(cases[i])}: ${error}`);
        failures++;
        continue;
      }
      assert.ok(!answer.error, `the original fails with ${answer.error} for ${JSON.stringify(cases[i])}`);
      assert.ok(
        equalJson(actual, answer.result),
        `${differences(actual, answer.result)}\n${JSON.stringify({ ignores, overrides })}`,
      );
    }
    assert.ok(failures < cases.length / 5, `${failures} cases failed on both sides`);
  });

  it('reads rules from annotations', () => {
    const target = (annotation: string): JsonObject => ({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: 'web',
        namespace: 'x',
        annotations: { 'argocd.argoproj.io/ignore-differences': annotation },
      },
    });
    assert.deepEqual(annotatedIgnores([undefined, target('jsonPointers:\n- /spec/replicas\n- /status')]), [
      {
        group: 'apps',
        kind: 'Deployment',
        name: 'web',
        namespace: 'x',
        jsonPointers: ['/spec/replicas', '/status'],
      },
    ]);
    for (const invalid of [
      '',
      'jsonPointers: []',
      'jqPathExpressions: [.spec]',
      'a: [',
      '- /spec',
      'jsonPointers: x',
    ])
      assert.deepEqual(annotatedIgnores([target(invalid)]), [], invalid);
  });

  it('collects trusted managers from settings and application', () => {
    const managers = (managedFieldsManagers: string[]): Partial<ResourceOverride> => ({
      IgnoreDifferences: { jsonPointers: null, jqPathExpressions: null, managedFieldsManagers },
    });
    const overrides = asMap({ 'apps/Deployment': managers(['hpa']), '*/*': managers(['all', 'hpa']) });
    const deployment = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', namespace: 'x' },
    };
    const rule = { group: '*', kind: 'Deployment', managedFieldsManagers: ['app'] };
    assert.deepEqual(trustedManagers(deployment, [rule], overrides), ['hpa', 'all', 'app']);
    assert.deepEqual(trustedManagers(deployment, [{ ...rule, name: 'other' }], new Map()), []);
  });
});
