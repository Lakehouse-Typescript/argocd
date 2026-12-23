import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diffResource, hideSecretData, LAST_APPLIED_ANNOTATION } from '../../src/diff/index.ts';
import { cloneJson, equalJson, type JsonObject, stringifyJson } from '../../src/json/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';

const DATA = join(import.meta.dirname, '..', 'fixtures', 'diff');
const load = (name: string): JsonObject => parseYaml(readFileSync(join(DATA, name), 'utf8')) as JsonObject;

const random = new Random(SEED);

/** A custom resource with a free-form spec. */
function customResource(): JsonObject {
  const value = (depth: number): unknown => {
    const kind = random.int(depth > 2 ? 4 : 7);
    if (kind === 0) return random.int(5);
    if (kind === 1) return random.pick(['a', 'b', '', '1Gi']);
    if (kind === 2) return random.pick([null, true, false, 1.5]);
    if (kind === 3) return random.pick([[], {}]);
    if (kind === 4) return Array.from({ length: random.int(4) }, () => value(depth + 1));
    return Object.fromEntries(
      Array.from({ length: random.int(4) }, () => [random.pick(['a', 'b', 'c', 'd']), value(depth + 1)]),
    );
  };
  return {
    apiVersion: 'example.com/v1',
    kind: 'Widget',
    metadata: { name: 'w', namespace: 'x' },
    spec: value(0),
  };
}

const applied = (object: JsonObject, original: JsonObject): JsonObject => ({
  ...object,
  metadata: {
    ...(object.metadata as JsonObject),
    annotations: { [LAST_APPLIED_ANNOTATION]: stringifyJson(original) },
  },
});

type Case = { config: JsonObject | null; live: JsonObject | null; ignoreAggregatedRoles?: boolean };

const cases: Case[] = [
  ...readdirSync(DATA)
    .filter((file) => /^(?!s[sm]d-).*-config\.json$/.test(file))
    .map((file) => file.slice(0, -12))
    .flatMap((name) => [
      { config: load(`${name}-config.json`), live: load(`${name}-live.json`) },
      { config: load(`${name}-config.json`), live: null },
      { config: null, live: load(`${name}-live.json`) },
    ]),
  ...[true, false].map((ignoreAggregatedRoles) => ({
    config: {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'ClusterRole',
      metadata: { name: 'r' },
      aggregationRule: { clusterRoleSelectors: [{ matchLabels: { a: 'b' } }] },
    },
    live: {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'ClusterRole',
      metadata: { name: 'r', creationTimestamp: '2024-01-01T00:00:00Z' },
      aggregationRule: { clusterRoleSelectors: [{ matchLabels: { a: 'b' } }] },
      rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }],
    },
    ignoreAggregatedRoles,
  })),
  {
    config: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 's' },
      stringData: { a: 'x', b: '1' },
      data: { a: 'eQ==', c: null },
    },
    live: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 's' },
      data: { a: 'eA==', b: 'MQ==', c: '' },
      type: 'Opaque',
    },
  },
  {
    config: {
      apiVersion: 'v1',
      kind: 'Endpoints',
      metadata: { name: 'e' },
      subsets: [
        {
          addresses: [{ ip: '10.0.0.2' }, { ip: '10.0.0.1' }],
          ports: [{ port: 80 }, { port: 443, name: 'b' }],
        },
        { addresses: [{ ip: '10.0.0.0' }], ports: [{ port: 80 }] },
      ],
    },
    live: {
      apiVersion: 'v1',
      kind: 'Endpoints',
      metadata: { name: 'e' },
      subsets: [
        { addresses: [{ ip: '10.0.0.0' }], ports: [{ port: 80, protocol: 'TCP' }] },
        {
          addresses: [{ ip: '10.0.0.1' }, { ip: '10.0.0.2' }],
          ports: [
            { port: 443, name: 'b', protocol: 'TCP' },
            { port: 80, protocol: 'TCP' },
          ],
        },
      ],
    },
  },
  {
    // A StatefulSet whose claim templates have defaults in the cluster.
    config: {
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: { name: 'db' },
      spec: {
        volumeClaimTemplates: [
          {
            metadata: { name: 'data' },
            spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1024Mi' } } },
          },
        ],
      },
    },
    live: {
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: { name: 'db' },
      spec: {
        volumeClaimTemplates: [
          {
            apiVersion: 'v1',
            kind: 'PersistentVolumeClaim',
            metadata: { name: 'data', creationTimestamp: null },
            spec: {
              accessModes: ['ReadWriteOnce'],
              resources: { requests: { storage: '1Gi' } },
              volumeMode: 'Filesystem',
            },
            status: { phase: 'Pending' },
          },
        ],
      },
    },
  },
  ...Array.from({ length: 1500 }, () => {
    const [config, live, original] = [customResource(), customResource(), customResource()];
    if (random.chance(0.4)) live.spec = cloneJson(config.spec);
    return { config, live: random.chance(0.6) ? applied(live, original) : live };
  }),
];

/** The original sorts the subsets and ports of Endpoints by a hash; any fixed order gives the same verdict. */
function ignoringSubsetOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ignoringSubsetOrder);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const sorted = ignoringSubsetOrder(item);
      const isUnordered = (key === 'subsets' || key === 'ports') && Array.isArray(sorted);
      return [key, isUnordered ? sorted.map(stringifyJson).sort() : sorted];
    }),
  );
}

describe('diffResource', () => {
  it(`agrees with gitops-engine on ${cases.length} cases`, () => {
    const answers = originalAnswers(
      'diff/diff',
      cases.map((p) => ({ op: 'diff', p })),
    );
    const wrong = cases.flatMap(({ config, live, ignoreAggregatedRoles = false }, i) => {
      const { result: want, error } = answers[i]!;
      if (error !== undefined) return [];
      const got = diffResource(config, live, { ignoreAggregatedRoles });
      const found = differences(ignoringSubsetOrder(got), ignoringSubsetOrder(want));
      return found.length === 0
        ? []
        : [`#${i} ${stringifyJson({ config, live }).slice(0, 1000)}\n${found.join('\n')}`];
    });
    assert.equal(wrong.length, 0, `${wrong.length} differ, first:\n${wrong.slice(0, 3).join('\n\n')}`);
    assert.ok(answers.filter(({ error }) => error !== undefined).length < 10);
  });
});

describe('hideSecretData', () => {
  it('replaces values the way Argo CD does', () => {
    const values = ['eA==', 'eQ==', 'eg==', '', 'eA=='];
    const secret = (): JsonObject | null => {
      if (random.chance(0.1)) return null;
      const data = (): JsonObject =>
        Object.fromEntries(
          ['a', 'b', 'c'].filter(() => random.chance(0.6)).map((key) => [key, random.pick(values)]),
        );
      const object: JsonObject = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 's' }, data: data() };
      if (random.chance(0.3)) object.stringData = { a: random.pick(['x', 'y']) };
      if (random.chance(0.3))
        (object.metadata as JsonObject).annotations = { token: random.pick(['t1', 't2']) };
      return random.chance(0.4) ? applied(object, { ...object, data: data() }) : object;
    };
    const pairs = Array.from({ length: 1500 }, () => ({
      target: secret(),
      live: secret(),
      annotations: random.chance(0.3)
        ? { token: true }
        : random.chance(0.1)
          ? { [LAST_APPLIED_ANNOTATION]: true }
          : {},
    }));
    const answers = originalAnswers(
      'diff/hide-secret',
      pairs.map((p) => ({ op: 'hideSecret', p })),
    );
    pairs.forEach(({ target, live, annotations }, i) => {
      const got = hideSecretData(target, live, Object.keys(annotations));
      assert.ok(
        equalJson(got, answers[i]!.result),
        `${stringifyJson(pairs[i])}\n got ${stringifyJson(got)}\nwant ${stringifyJson(answers[i])}`,
      );
    });
  });

  it('hides a last applied configuration it cannot read', () => {
    const live = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 's', annotations: { [LAST_APPLIED_ANNOTATION]: '{"data":{"a":"secret' } },
    };
    assert.ok(!stringifyJson(hideSecretData(null, live)).includes('secret'));
  });
});
