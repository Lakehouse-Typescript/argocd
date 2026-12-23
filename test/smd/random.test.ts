import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleAnswer, OracleCall } from '../../scripts/oracle.ts';
import { resolveParseableType } from '../../src/diff/managed-fields.ts';
import { equalJson, type JsonObject, stringifyJson } from '../../src/json/index.ts';
import { gvkOf } from '../../src/kube/types.ts';
import { deducedType, FieldSet, ParseableType, readSchema, TypeParser } from '../../src/smd/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { mutate, randomObject } from '../support/kube-generator.ts';
import {
  attempt,
  clusterDocument,
  comparable,
  mix,
  ORACLE,
  randomSchema,
  randomValue,
  someFields,
  valueFor,
  WIDGET,
  widgetDocument,
} from './support.ts';

type Example = { type: ParseableType; lhs: unknown; rhs: unknown; remove: string; allowDuplicates: boolean };

const random = new Random(SEED);
const calls: OracleCall[] = [];
/** The example for each call; calls that only choose a schema have none. */
const examples: (Example | undefined)[] = [];

function choose(op: 'openapi' | 'schema', p: string): void {
  calls.push({ op, p });
  examples.push(undefined);
}

function add(type: ParseableType, lhs: unknown, rhs: unknown, how: JsonObject): void {
  const allowDuplicates = random.chance(0.3);
  let remove = '';
  try {
    const both = [lhs, rhs].map((value) => type.parse(value, { allowDuplicates: true }).toFieldSet());
    remove = someFields(random, both[0]!.union(both[1]!)).toFieldsV1();
  } catch {
    // The value does not fit its type.
  }
  calls.push({ op: 'typed', p: { ...how, lhs, rhs, remove, allowDuplicates } });
  examples.push({ type, lhs, rhs, remove, allowDuplicates });
}

function run({ type, lhs, rhs, remove, allowDuplicates }: Example): OracleAnswer {
  const left = attempt(() => type.parse(lhs, { allowDuplicates }));
  if ('error' in left) return left;
  const result: JsonObject = { fields: attempt(() => left.toFieldSet().toFieldsV1()) };
  if (remove) result.without = left.removeItems(FieldSet.fromFieldsV1(JSON.parse(remove))).value;
  const right = attempt(() => type.parse(rhs, { allowDuplicates }));
  if ('error' in right) return { result: { ...result, rhs: right } };
  result.compare = attempt(() => {
    const { added, modified, removed } = left.compare(right);
    return { added: added.toFieldsV1(), modified: modified.toFieldsV1(), removed: removed.toFieldsV1() };
  });
  result.merge = attempt(() => left.merge(right).value);
  return { result };
}

// What built-in kinds and OpenAPI documents seldom have: references that change a list or a map, lists in lists.
const RARE_SCHEMA = `types:
- name: root
  map:
    fields:
    - {name: atomicList, type: {namedType: list, elementRelationship: atomic}}
    - {name: atomicMap, type: {namedType: root, elementRelationship: atomic}}
    - {name: list, type: {namedType: list}}
- name: list
  list:
    elementRelationship: associative
    keys: [name]
    elementType:
      map:
        fields:
        - {name: name, type: {scalar: string}}
        - {name: ports, type: {list: {elementRelationship: associative, elementType: {scalar: numeric}}}}
`;
const RARE_ITEMS = [
  [[{ name: 'a', ports: [1] }, { name: 'b' }], [{ name: 'a', ports: [2, 2] }]],
  [[{ name: 'a', ports: [1, 1, 2] }], [{ name: 'b' }, { name: 'a', ports: [2, 1] }]],
  [
    [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
    [{ name: 'c' }, { name: 'd' }, { name: 'a' }],
  ],
];

describe('random values', () => {
  choose('schema', RARE_SCHEMA);
  const root = new ParseableType(readSchema(parseYaml(RARE_SCHEMA)), { namedType: 'root' });
  for (const [lhs, rhs] of RARE_ITEMS) {
    for (const field of ['atomicList', 'list']) {
      for (let i = 0; i < 5; i++) {
        add(root, { [field]: lhs }, { [field]: rhs }, { type: 'root' });
        add(root, { atomicMap: { [field]: lhs } }, { atomicMap: { [field]: rhs } }, { type: 'root' });
      }
    }
  }

  const count = process.env.SEED ? 400 : 25;
  for (let i = 0; i < count; i++) {
    const schema = randomSchema(random);
    const document = widgetDocument(schema);
    choose('openapi', stringifyJson(document));
    const type = TypeParser.fromOpenApi(document).typeOf(WIDGET)!;
    const widget = (spec: unknown): JsonObject => ({
      ...{ apiVersion: 'example.com/v1', kind: 'Widget', metadata: { name: 'w' } },
      spec,
    });
    for (let j = 0; j < 16; j++) {
      const lhs = valueFor(random, schema);
      const rhs = mix(random, lhs, valueFor(random, schema));
      add(type, widget(lhs), widget(rhs), { gvk: WIDGET });
    }
  }
  for (let i = 0; i < count; i++) {
    const lhs = randomValue(random);
    add(deducedType, lhs, mix(random, lhs, randomValue(random)), {});
  }

  const cluster = clusterDocument();
  const parser = TypeParser.fromOpenApi(JSON.parse(cluster));
  choose('openapi', cluster);
  const kinds = [
    ['apps/v1', 'Deployment'],
    ['v1', 'Service'],
    ['v1', 'ConfigMap'],
    ['v1', 'PersistentVolumeClaim'],
    ['v1', 'PersistentVolume'],
    ['policy/v1', 'PodDisruptionBudget'],
    ['autoscaling/v2', 'HorizontalPodAutoscaler'],
  ] as const;
  for (let i = 0; i < 2 * count; i++) {
    const [apiVersion, kind] = random.pick(kinds);
    const lhs = randomObject(random, apiVersion, kind);
    const rhs = mutate(random, lhs, randomObject(random, apiVersion, kind));
    const gvk = gvkOf(lhs);
    const resolve = random.chance(0.5);
    add(resolve ? resolveParseableType(gvk, parser) : parser.typeOf(gvk)!, lhs, rhs, { gvk, resolve });
  }

  it('gives the results of the original', () => {
    const answers = originalAnswers('smd/random', calls, ORACLE);
    let valid = 0;
    examples.forEach((example, i) => {
      if (!example) return;
      const actual = comparable(run(example));
      const expected = comparable(answers[i]!);
      if (answers[i]!.error === undefined) valid++;
      if (!equalJson(actual, expected))
        assert.fail(`${differences(actual, expected).join('\n')}\n${stringifyJson(calls[i]).slice(0, 3000)}`);
    });
    assert.ok(valid > 0.6 * calls.length, `only ${valid} of ${calls.length} cases are valid`);
  });
});
