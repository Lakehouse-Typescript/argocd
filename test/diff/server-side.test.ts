import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { OracleAnswer, OracleCall } from '../../scripts/oracle.ts';
import { LAST_APPLIED_ANNOTATION } from '../../src/diff/index.ts';
import { serverSideDiff } from '../../src/diff/server-side.ts';
import {
  cloneJson,
  deletePath,
  equalJson,
  getArray,
  getPath,
  type JsonObject,
  setPath,
  stringifyJson,
} from '../../src/json/index.ts';
import type { ManagedFieldsEntry } from '../../src/kube/types.ts';
import { TypeParser } from '../../src/smd/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import {
  clusterDocument,
  comparable,
  mix,
  ORACLE,
  randomSchema,
  someFields,
  valueFor,
  WIDGET,
  widgetDocument,
} from '../smd/support.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { mutate, randomObject } from '../support/kube-generator.ts';

const MANAGER = 'argocd-controller';
const cluster = clusterDocument();
const clusterParser = TypeParser.fromOpenApi(JSON.parse(cluster));

/** One comparison, in the form in which the oracle gets it. */
interface Example {
  config: JsonObject | null;
  live: JsonObject | null;
  /** What the dry run returns. */
  predicted?: JsonObject;
  /** The dry run fails with this message. */
  fail?: string;
  keepMutations?: boolean;
  /** A field that the ignore rules remove. */
  remove?: string[];
}

type Result = { modified: boolean; live: JsonObject; predicted: JsonObject; sent: unknown };

async function run(example: Example, parser = clusterParser): Promise<Result> {
  const { remove, predicted, fail } = example;
  let sent: unknown = null;
  const result = await serverSideDiff(example.config, example.live, {
    parser,
    manager: MANAGER,
    ignoreMutationWebhook: !example.keepMutations,
    ...(remove && {
      normalize: (object: JsonObject) => {
        deletePath(object, ...remove);
        return object;
      },
    }),
    dryRun: async (config, manager) => {
      sent = cloneJson({ config, manager });
      if (fail) throw new Error(fail);
      return predicted ?? {};
    },
  });
  return {
    modified: result.modified,
    live: result.normalizedLive as JsonObject,
    predicted: result.predictedLive as JsonObject,
    sent,
  };
}

const callFor = (example: Example): OracleCall => ({
  op: 'serverSideDiff',
  p: { manager: MANAGER, ...example },
});

const useDocument = (p: string): OracleCall => ({ op: 'openapi', p });

async function check(example: Example, parser: TypeParser, answer: OracleAnswer): Promise<void> {
  const before = stringifyJson(example);
  const actual: OracleAnswer = await run(example, parser).then(
    (result) => ({ result }),
    (error: Error) => ({ error: error.message }),
  );
  assert.equal(stringifyJson(example), before, 'the arguments must not change');
  const [ours, original] = [comparable(actual), comparable(answer)];
  if (!equalJson(ours, original)) {
    const all = [actual.error, answer.error, ...differences(ours, original), before.slice(0, 5000)];
    assert.fail(all.filter(Boolean).join('\n'));
  }
}

const DATA = join(import.meta.dirname, '..', 'fixtures', 'diff');
const load = (name: string): JsonObject => parseYaml(readFileSync(join(DATA, name), 'utf8')) as JsonObject;
const files = (config: string, live: string, predicted: string): Example => ({
  config: load(config),
  live: load(live),
  predicted: load(predicted),
});

const owned = (fieldsV1: JsonObject): ManagedFieldsEntry[] => [
  { manager: MANAGER, operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1 },
];
const deployment = (metadata: JsonObject, replicas: number): JsonObject => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'my-deploy', namespace: 'default', ...metadata },
  spec: { replicas },
});
const ownsReplicas = { managedFields: owned({ 'f:spec': { 'f:replicas': {} } }) };
const configMap = (metadata: JsonObject, data?: JsonObject): JsonObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'my-cm', namespace: 'default', ...metadata },
  ...(data && { data }),
});
const secret = (metadata: JsonObject): JsonObject => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name: 'my-secret', namespace: 'default', ...metadata },
  type: 'Opaque',
  data: { password: 'U0VDUkVUVkFM' },
});
const annotationOnlySecret = 'QU5OT1RBVElPTk9OTFk=';
const lastApplied = (password: string): JsonObject => ({
  annotations: { [LAST_APPLIED_ANNOTATION]: stringifyJson({ kind: 'Secret', data: { password } }) },
});

const ssdService = files(
  'ssd-service-config.yaml',
  'ssd-service-live.yaml',
  'ssd-service-predicted-live.json',
);
const sentinel = deployment({}, 1);

/** The cases of TestServerSideDiff in gitops-engine/pkg/diff/diff_test.go, with what each expects. */
const cases: Record<string, { example: Example; expect(result: Result): void }> = {
  'ignores the changes of mutating webhooks by default': {
    example: ssdService,
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      assert.equal(getPath(predicted, 'spec', 'internalTrafficPolicy'), 'Cluster');
      assert.equal(getPath(live, 'spec', 'internalTrafficPolicy'), 'Cluster');
      assert.equal(getPath(predicted, 'metadata', 'annotations', LAST_APPLIED_ANNOTATION), undefined);
      assert.equal(getPath(live, 'metadata', 'annotations', LAST_APPLIED_ANNOTATION), undefined);
      assert.equal(getPath(predicted, 'metadata', 'labels', 'event'), undefined);
    },
  },
  'removes a field and undoes the changes of a webhook': {
    example: files('smd-deploy2-config.yaml', 'smd-deploy2-live.yaml', 'smd-deploy2-predicted-live.json'),
    expect({ modified, live, predicted }) {
      // The original's test expects true because it leaves out the first normalization of the live object.
      assert.equal(modified, false);
      for (const object of [live, predicted]) {
        const containers = getPath(object, 'spec', 'template', 'spec', 'containers') as JsonObject[];
        assert.equal(containers.length, 1);
        assert.deepEqual(getPath(containers, 0, 'resources', 'requests'), { cpu: '500m', memory: '512Mi' });
      }
    },
  },
  'includes the changes of mutating webhooks on demand': {
    example: { ...ssdService, keepMutations: true },
    expect({ modified, predicted }) {
      assert.equal(modified, true);
      assert.ok(getPath(predicted, 'metadata', 'labels', 'event'));
    },
  },
  'includes nested fields like ports and env': {
    example: files(
      'ssd-deploy-nested-config.yaml',
      'ssd-deploy-nested-live.yaml',
      'ssd-deploy-nested-predicted-live.json',
    ),
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      const list = (object: JsonObject, name: string, key: string): unknown[] => {
        const items = getPath(object, 'spec', 'template', 'spec', 'containers', 0, name) as JsonObject[];
        return items.map((item) => item[key]);
      };
      assert.deepEqual(list(predicted, 'ports', 'containerPort'), [80, 443]);
      assert.equal(list(live, 'ports', 'containerPort').length, 1);
      assert.deepEqual(list(predicted, 'env', 'name'), ['ENV_VAR1', 'ENV_VAR2']);
      assert.equal(list(live, 'env', 'name').length, 1);
    },
  },
  'works after a manual kubectl apply': {
    example: files(
      'ssd-deploy-with-manual-apply-config.yaml',
      'ssd-deploy-with-manual-apply-live.yaml',
      'ssd-deploy-with-manual-apply-predicted-live.json',
    ),
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      const ports = ['spec', 'template', 'spec', 'containers', 0, 'ports'];
      const portsOf = (object: JsonObject): unknown[] =>
        (getPath(object, ...ports) as JsonObject[]).map(({ containerPort }) => containerPort);
      assert.deepEqual(portsOf(predicted), [80, 40]);
      assert.equal(portsOf(live).length, 1);
      assert.equal(getPath(predicted, 'metadata', 'annotations', LAST_APPLIED_ANNOTATION), undefined);
    },
  },
  'shows removed labels': {
    example: files(
      'ssd-svc-no-label-config.yaml',
      'ssd-svc-label-live.yaml',
      'ssd-svc-no-label-predicted-live.json',
    ),
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      assert.equal(getPath(predicted, 'metadata', 'labels', 'delete-me'), undefined);
      assert.notEqual(getPath(live, 'metadata', 'labels', 'delete-me'), undefined);
    },
  },
  'applies ignore rules after the dry run': {
    example: { ...ssdService, remove: ['spec', 'sessionAffinity'] },
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      assert.ok(getPath(predicted, 'spec', 'ports') && getPath(predicted, 'spec', 'selector'));
      for (const object of [live, predicted])
        assert.equal(getPath(object, 'spec', 'sessionAffinity'), undefined);
    },
  },
  'keeps the key fields of list items that have several': {
    example: files(
      'ssd-deploy-composite-key-config.yaml',
      'ssd-deploy-composite-key-live.yaml',
      'ssd-deploy-composite-key-predicted-live.json',
    ),
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      const containers = (object: JsonObject): JsonObject[] =>
        getPath(object, 'spec', 'template', 'spec', 'containers') as JsonObject[];
      assert.equal(containers(predicted).length, 2);
      const [nginx] = containers(predicted);
      assert.equal(nginx?.name, 'nginx');
      const ports = nginx.ports as JsonObject[];
      assert.deepEqual(
        ports.map(({ containerPort }) => containerPort).toSorted(),
        [443, 80, 8080].toSorted(),
      );
      for (const { protocol } of ports) assert.equal(protocol, 'TCP');
      assert.equal(ports.find(({ containerPort }) => containerPort === 8080)?.name, 'metrics');
      assert.equal(getArray(containers(live)[0], 'ports').length, 2);
    },
  },
  'ignores the resource version': {
    example: {
      config: deployment({}, 1),
      live: deployment({ resourceVersion: '12345', ...ownsReplicas }, 1),
      predicted: deployment({ resourceVersion: '99999', ...ownsReplicas }, 1),
      keepMutations: true,
    },
    expect({ modified, live, predicted }) {
      assert.equal(modified, false);
      for (const { metadata } of [live, predicted])
        assert.ok(!('resourceVersion' in (metadata as JsonObject)));
    },
  },
  'ignores a generation that changed because of an ignored field': {
    example: {
      config: deployment({}, 2),
      live: deployment({ generation: 495, ...ownsReplicas }, 1),
      predicted: deployment({ generation: 496, ...ownsReplicas }, 2),
      keepMutations: true,
      remove: ['spec', 'replicas'],
    },
    expect({ modified, live, predicted }) {
      assert.equal(modified, false);
      for (const { metadata } of [live, predicted]) assert.ok(!('generation' in (metadata as JsonObject)));
    },
  },
  'shows removed keys of a ConfigMap': {
    example: files(
      'ssd-configmap-config.yaml',
      'ssd-configmap-live.yaml',
      'ssd-configmap-predicted-live.json',
    ),
    expect({ modified, live, predicted }) {
      assert.equal(modified, true);
      assert.deepEqual(Object.keys(predicted.data as JsonObject).sort(), ['key1', 'key2']);
      assert.deepEqual(Object.keys(live.data as JsonObject).sort(), ['key1', 'key2', 'key3']);
    },
  },
  'ignores a field that another manager removed after the live object was read': {
    example: {
      config: configMap({}, { key1: 'value1' }),
      live: configMap(
        {
          annotations: { 'argocd.argoproj.io/hydrate': 'normal' },
          managedFields: [
            ...owned({ 'f:data': { 'f:key1': {} } }),
            {
              manager: 'argocd-server',
              operation: 'Update',
              fieldsV1: { 'f:metadata': { 'f:annotations': { 'f:argocd.argoproj.io/hydrate': {} } } },
            },
          ],
        },
        { key1: 'value1' },
      ),
      predicted: configMap({ managedFields: owned({ 'f:data': { 'f:key1': {} } }) }, { key1: 'value1' }),
    },
    expect({ modified }) {
      assert.equal(modified, false);
    },
  },
  'removes the last applied configuration': {
    example: {
      config: configMap({}, { key1: 'value1' }),
      live: configMap(lastApplied('x')),
      predicted: configMap(lastApplied('x'), { key1: 'value1' }),
      keepMutations: true,
    },
    expect({ live, predicted }) {
      assert.ok(!stringifyJson([live, predicted]).includes(LAST_APPLIED_ANNOTATION));
    },
  },
  'does not show secrets of the last applied configuration': {
    example: {
      config: secret({}),
      live: secret(lastApplied(annotationOnlySecret)),
      predicted: secret(lastApplied(annotationOnlySecret)),
      keepMutations: true,
    },
    expect({ live, predicted }) {
      assert.ok(!stringifyJson([live, predicted]).includes(annotationOnlySecret));
    },
  },
};

/** Cases that are not in the original's tests. */
const errors: Example[] = [
  { config: sentinel, live: null },
  { config: null, live: sentinel },
  { config: null, live: null },
  { config: sentinel, live: sentinel, fail: 'no access' },
  { config: sentinel, live: sentinel, predicted: sentinel },
  { config: sentinel, live: sentinel, predicted: { ...sentinel, metadata: { managedFields: owned({}) } } },
  {
    config: sentinel,
    live: sentinel,
    predicted: { ...sentinel, kind: 'Unknown', metadata: { name: 'x', managedFields: owned({}) } },
  },
  {
    config: sentinel,
    live: sentinel,
    predicted: { ...configMap({ managedFields: owned({}) }), kind: 'Unknown' },
  },
  { config: sentinel, live: sentinel, predicted: { ...deployment(ownsReplicas, 1), unknown: 1 } },
  { config: sentinel, live: { ...sentinel, unknown: 1 }, predicted: deployment(ownsReplicas, 1) },
];

describe('serverSideDiff', () => {
  const examples = [...Object.values(cases).map(({ example }) => example), ...errors];
  const answers = originalAnswers(
    'smd/server-side',
    [useDocument(cluster), ...examples.map(callFor)],
    ORACLE,
  ).slice(1);
  Object.entries(cases).forEach(([name, { example, expect }], i) => {
    it(name, async () => {
      expect(await run(example));
      await check(example, clusterParser, answers[i]!);
    });
  });

  it('gives the errors and the results without a dry run of the original', async () => {
    const start = examples.length - errors.length;
    for (const [i, example] of errors.entries()) await check(example, clusterParser, answers[start + i]!);
  });

  it('reports managed fields that cannot be read', async () => {
    const predicted = deployment({ managedFields: owned({ 'f:spec': 1 } as JsonObject) }, 1);
    await assert.rejects(run({ config: sentinel, live: sentinel, predicted }), {
      code: 'COMPARISON_FAILED',
      message: /: error building managedFields set: ReadMapCB: expect \{ or n, but found 1$/,
    });
  });

  it('passes the signal on', async () => {
    const { signal } = new AbortController();
    let received: AbortSignal | undefined;
    await serverSideDiff(sentinel, sentinel, {
      manager: MANAGER,
      signal,
      ignoreMutationWebhook: false,
      dryRun: async (config, _manager, given) => {
        received = given;
        return config;
      },
    });
    assert.equal(received, signal);
  });
});

// TestServerSideDiffPreservesManagerOwnedFieldUnderWebhookMutation and
// TestServerSideDiffDetectsRemovalOfManagerOwnedPreserveUnknownSubtree.
describe('serverSideDiff below x-kubernetes-preserve-unknown-fields', () => {
  const document = widgetDocument({ type: 'object', 'x-kubernetes-preserve-unknown-fields': true });
  const parser = TypeParser.fromOpenApi(document);
  const widget = (spec: JsonObject, fields?: JsonObject): JsonObject => ({
    apiVersion: 'example.com/v1',
    kind: 'Widget',
    metadata: { name: 'test-widget', ...(fields && { managedFields: owned({ 'f:spec': fields }) }) },
    spec,
  });
  const value = { 'f:configuration': { 'f:value': {} } };
  const changed: Example = {
    config: widget({ configuration: { value: 'new' } }),
    live: widget({ configuration: { value: 'old' } }),
    predicted: widget({ configuration: { value: 'new' }, unrelated: 'injected-by-webhook' }, value),
  };
  const removed: Example = {
    config: widget({ replicas: 1 }),
    live: widget({ replicas: 1, configuration: { value: 'old' } }, { ...value, 'f:replicas': {} }),
    predicted: widget({ replicas: 1 }, { 'f:replicas': {} }),
  };
  const answers = originalAnswers(
    'smd/server-side-widget',
    [useDocument(stringifyJson(document)), callFor(changed), callFor(removed)],
    ORACLE,
  );

  it('keeps an owned field when a webhook adds a field next to it', async () => {
    const { modified, predicted } = await run(changed, parser);
    assert.equal(modified, true);
    assert.deepEqual(predicted.spec, { configuration: { value: 'new' } });
    await check(changed, parser, answers[1]!);
  });

  it('shows the removal of a map of which only a field is owned', async () => {
    const { modified, predicted } = await run(removed, parser);
    assert.equal(modified, true);
    assert.deepEqual(predicted.spec, { replicas: 1 });
    await check(removed, parser, answers[2]!);
  });
});

it('serverSideDiff agrees with the original on random objects', async () => {
  const random = new Random(SEED);
  const calls: OracleCall[] = [];
  const examples: ([Example, TypeParser] | undefined)[] = [];
  const choose = (document: string): TypeParser => {
    calls.push(useDocument(document));
    examples.push(undefined);
    return TypeParser.fromOpenApi(JSON.parse(document));
  };

  /** Adds managed fields: each manager owns some of the fields. */
  const withOwners = (object: JsonObject, parser: TypeParser, gvk = WIDGET): JsonObject => {
    let fields: ManagedFieldsEntry[] = [];
    try {
      const all = parser.typeOf(gvk)!.parse(object, { allowDuplicates: true }).toFieldSet();
      fields = [MANAGER, MANAGER, 'kubectl'].map((manager, i) => ({
        manager,
        operation: i === 0 ? 'Apply' : 'Update',
        fieldsV1: JSON.parse(someFields(random, all, i === 0 ? 0.7 : 0.1).toFieldsV1()),
      }));
    } catch {
      // The object does not fit its type.
    }
    const result = cloneJson(object);
    setPath(result, ['metadata', 'managedFields'], fields);
    return result;
  };
  const add = (example: Example, parser: TypeParser): void => {
    if (random.chance(0.1)) example.keepMutations = true;
    if (random.chance(0.2)) example.remove = ['spec', random.pick(['a', 'b', 'replicas', 'template'])];
    calls.push(callFor(example));
    examples.push([example, parser]);
  };

  const count = process.env.SEED ? 300 : 25;
  for (let i = 0; i < count; i++) {
    const schema = randomSchema(random);
    const parser = choose(stringifyJson(widgetDocument(schema)));
    const widget = (spec: unknown): JsonObject => ({
      apiVersion: 'example.com/v1',
      kind: 'Widget',
      metadata: { name: 'w', generation: random.int(3), labels: { a: random.pick(['x', 'y']) } },
      spec,
    });
    for (let j = 0; j < 8; j++) {
      const live = valueFor(random, schema);
      const config = mix(random, live, valueFor(random, schema));
      const predicted = mix(random, mix(random, live, config), valueFor(random, schema));
      const objects = {
        live: withOwners(widget(live), parser),
        predicted: withOwners(widget(predicted), parser),
      };
      add({ config: widget(config), ...objects }, parser);
    }
  }
  const parser = choose(cluster);
  const kinds = [
    ['apps/v1', 'Deployment', 'apps'],
    ['v1', 'Service', ''],
    ['v1', 'ConfigMap', ''],
    ['v1', 'PersistentVolumeClaim', ''],
  ] as const;
  for (let i = 0; i < 2 * count; i++) {
    const [apiVersion, kind, group] = random.pick(kinds);
    const object = (): JsonObject => randomObject(random, apiVersion, kind);
    const gvk = { group, version: 'v1', kind };
    const live = object();
    const config = mutate(random, live, object());
    const predicted = mutate(random, config, live);
    const objects = { live: withOwners(live, parser, gvk), predicted: withOwners(predicted, parser, gvk) };
    add({ config, ...objects }, parser);
  }

  const answers = originalAnswers('smd/server-side-random', calls, ORACLE);
  for (const [i, example] of examples.entries()) if (example) await check(...example, answers[i]!);
  const valid = answers.filter(({ error }) => error === undefined).length;
  assert.ok(valid > 0.5 * calls.length, `only ${valid} of ${calls.length} cases are valid`);
});
