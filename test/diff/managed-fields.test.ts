import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { OracleAnswer, OracleCall } from '../../scripts/oracle.ts';
import { normalizeManagedFields, resolveParseableType } from '../../src/diff/managed-fields.ts';
import {
  cloneJson,
  equalJson,
  getArray,
  getPath,
  type JsonObject,
  setPath,
  stringifyJson,
} from '../../src/json/index.ts';
import { gvkOf } from '../../src/kube/types.ts';
import { deducedType, type FieldSet, type ParseableType, TypeParser } from '../../src/smd/index.ts';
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

const DATA = join(import.meta.dirname, '..', 'fixtures', 'smd');
const load = (name: string): JsonObject => parseYaml(readFileSync(join(DATA, name), 'utf8')) as JsonObject;

const cluster = clusterDocument();
const parser = TypeParser.fromOpenApi(JSON.parse(cluster));
const DEPLOYMENT = { group: 'apps', version: 'v1', kind: 'Deployment' };
const WEBHOOK = {
  group: 'admissionregistration.k8s.io',
  version: 'v1',
  kind: 'MutatingWebhookConfiguration',
};

// The cases of util/argo/managedfields/managed_fields_test.go. Missing objects cannot be given here.
describe('normalizeManagedFields', () => {
  const live = load('live-deployment-with-managed-replica.yaml');
  const config = load('desired-deployment.yaml');
  const type = resolveParseableType(DEPLOYMENT, parser);
  const numbers = (object: JsonObject): unknown[] => [
    getPath(object, 'spec', 'replicas'),
    getPath(object, 'spec', 'revisionHistoryLimit'),
  ];

  it('removes fields that trusted managers have changed', () => {
    const managers = ['kube-controller-manager', 'revision-history-manager'];
    const before = stringifyJson([live, config]);
    const result = normalizeManagedFields(live, config, managers, type);
    assert.deepEqual(numbers(result.live), [undefined, undefined]);
    assert.deepEqual(numbers(result.config), [undefined, undefined]);
    assert.equal(stringifyJson([live, config]), before);
  });

  it('keeps fields of other managers', () => {
    for (const managers of [['another-manager'], []]) {
      const result = normalizeManagedFields(live, config, managers, type);
      assert.deepEqual(numbers(result.live), [2, 3]);
      assert.deepEqual(numbers(result.config), [3, 1]);
    }
  });

  it('removes fields inside of list items', () => {
    const result = normalizeManagedFields(
      load('live-validating-webhook.yaml'),
      load('desired-validating-webhook.yaml'),
      ['external-secrets'],
      resolveParseableType({ ...WEBHOOK, kind: 'ValidatingWebhookConfiguration' }, parser),
    );
    for (const object of [result.live, result.config]) {
      const webhooks = getArray(object, 'webhooks');
      assert.equal(webhooks.length, 1);
      assert.ok(getPath(webhooks, 0, 'clientConfig', 'service'));
      assert.equal(getPath(webhooks, 0, 'clientConfig', 'caBundle'), undefined);
    }
  });

  it('returns objects that do not fit their type', () => {
    const invalid = { ...config, spec: { ...(config.spec as JsonObject), hello: 'world' } };
    const result = normalizeManagedFields(live, invalid, ['kube-controller-manager'], type);
    assert.deepEqual(result, { live, config: invalid });
  });

  it('works without a schema', () => {
    const result = normalizeManagedFields(live, config, ['kube-controller-manager'], deducedType);
    assert.deepEqual(numbers(result.live), [undefined, 3]);
    assert.deepEqual(numbers(result.config), [undefined, 1]);
  });

  it('reports managed fields that cannot be read', () => {
    const broken = cloneJson(live);
    setPath(broken, ['metadata', 'managedFields'], [{ manager: 'x', fieldsV1: { spec: {} } }]);
    assert.throws(() => normalizeManagedFields(broken, config, ['x'], type), {
      message: 'error normalizing manager x: parsing key as path element: missing colon: spec',
    });
  });
});

describe('resolveParseableType', () => {
  it('finds the type of a kind', () => {
    assert.equal(resolveParseableType(DEPLOYMENT, undefined), deducedType);
    assert.equal(resolveParseableType(WIDGET, parser), deducedType);
    const helm = { group: 'helm.cattle.io', version: 'v1', kind: 'HelmChart' };
    assert.equal(resolveParseableType(helm, parser).schema, parser.typeOf(helm)?.schema);
    // Built-in kinds do not depend on what the cluster says.
    const reduced = TypeParser.fromOpenApi({
      definitions: {
        'io.k8s.api.apps.v1.Deployment': { type: 'object', 'x-kubernetes-group-version-kind': [DEPLOYMENT] },
      },
    });
    const type = resolveParseableType(DEPLOYMENT, reduced);
    assert.equal(type.schema, resolveParseableType(WEBHOOK, parser).schema);
    assert.throws(() => type.parse({ unknown: 1 }), { message: '.unknown: field not declared in schema' });
  });
});

it('normalizeManagedFields agrees with the original on random objects', () => {
  const random = new Random(SEED);
  const calls: OracleCall[] = [];
  const checks: ((answer: OracleAnswer) => void)[] = [];
  const choose = (document: string): TypeParser => {
    calls.push({ op: 'openapi', p: document });
    checks.push(() => {});
    return TypeParser.fromOpenApi(JSON.parse(document));
  };

  const add = (source: JsonObject, config: JsonObject, type: ParseableType, how: JsonObject): void => {
    const live = cloneJson(source);
    let fields: FieldSet | undefined;
    try {
      const all = type.parse(live).toFieldSet();
      const { modified } = type.parse(live).compare(type.parse(config));
      fields = all.union(modified);
    } catch {
      // The objects do not fit their type.
    }
    const managedFields = ['a', 'b', 'a'].map((manager) => ({
      manager,
      fieldsV1: fields ? JSON.parse(someFields(random, fields, 0.4).toFieldsV1()) : { 'f:spec': {} },
    }));
    setPath(live, ['metadata', 'managedFields'], managedFields);
    const managers = random.pick([['a'], ['a'], ['b'], ['a', 'b'], ['c'], []]);
    calls.push({ op: 'normalizeManagedFields', p: { live, config, managers, ...how } });
    checks.push((answer) => {
      let actual: OracleAnswer;
      try {
        actual = { result: normalizeManagedFields(live, config, managers, type) };
      } catch (error) {
        actual = { error: (error as Error).message };
      }
      // The original gives no objects back when there is nothing to do.
      const expected = answer.result === null && !answer.error ? { result: { live, config } } : answer;
      const [ours, original] = [comparable(actual), comparable(expected)];
      if (!equalJson(ours, original))
        assert.fail(
          `${differences(ours, original).join('\n')}\n${stringifyJson({ live, config, managers })}`,
        );
    });
  };

  const count = process.env.SEED ? 400 : 25;
  for (let i = 0; i < count; i++) {
    const schema = randomSchema(random);
    const widgetParser = choose(stringifyJson(widgetDocument(schema)));
    const widget = (spec: unknown): JsonObject => ({
      apiVersion: 'example.com/v1',
      kind: 'Widget',
      metadata: { name: 'w' },
      spec,
    });
    for (let j = 0; j < 8; j++) {
      const live = valueFor(random, schema);
      const config = mix(random, live, valueFor(random, schema));
      const deduced = random.chance(0.2);
      const type = deduced ? deducedType : resolveParseableType(WIDGET, widgetParser);
      add(widget(live), widget(config), type, deduced ? { deduced } : { gvk: WIDGET });
    }
  }
  choose(cluster);
  for (let i = 0; i < 2 * count; i++) {
    const [apiVersion, kind] = random.pick([
      ['apps/v1', 'Deployment'],
      ['v1', 'Service'],
      ['admissionregistration.k8s.io/v1', 'MutatingWebhookConfiguration'],
      ['autoscaling/v2', 'HorizontalPodAutoscaler'],
    ] as const);
    const live = randomObject(random, apiVersion, kind);
    const gvk = gvkOf(live);
    add(
      live,
      mutate(random, live, randomObject(random, apiVersion, kind)),
      resolveParseableType(gvk, parser),
      { gvk },
    );
  }

  const answers = originalAnswers('smd/managed-fields-random', calls, ORACLE);
  checks.forEach((check, i) => {
    check(answers[i]!);
  });
});
