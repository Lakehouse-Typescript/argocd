import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { deducedType, FieldSet, ParseableType, readSchema } from '../../src/smd/index.ts';
import { compareValues, equalValues, valueText } from '../../src/smd/value.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { originalAnswers } from '../support/conformance.ts';

type Row = Record<string, string>;
type Case<R = Row> = { name: string; type: string; schema: string | null; rows: R[] };
type Tables = Record<'merge' | 'fields' | 'compare' | 'remove', Case[]> & {
  validate: Case<{ kind: 'valid' | 'invalid' | 'duplicates'; objects: string[] | null }>[];
};

const file = join(import.meta.dirname, '..', 'fixtures', 'smd', 'tables.json.gz');
const tables = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as Tables;

/** Some rows have one closing brace too many. The YAML parser of the original stops before it. */
function read(yaml: string): unknown {
  const isTooLong = yaml.split('}').length > yaml.split('{').length;
  return parseYaml(isTooLong ? yaml.slice(0, -1) : yaml);
}

const typeOf = ({ type, schema }: Pick<Case, 'type' | 'schema'>): ParseableType =>
  schema === null ? deducedType : new ParseableType(readSchema(parseYaml(schema)), { namedType: type });

/** Runs one test for each case of a table of structured-merge-diff's typed/*_test.go. */
function table(cases: readonly Case[], check: (type: ParseableType, row: Row) => void): void {
  for (const example of cases) {
    it(example.name, () => {
      const type = typeOf(example);
      assert.ok(example.rows.length > 0);
      for (const row of example.rows) check(type, row);
    });
  }
}

const text = (fields: string | undefined): string =>
  FieldSet.fromFieldsV1(JSON.parse(fields ?? '')).toString();
const duplicates = { allowDuplicates: true };

describe('validation', () => {
  for (const example of tables.validate) {
    const type = typeOf(example);
    for (const { kind, objects } of example.rows) {
      it(`${example.name}: ${kind} objects`, () => {
        for (const yaml of objects ?? []) {
          const object = read(yaml);
          if (kind === 'valid') type.parse(object);
          else assert.throws(() => type.parse(object), { code: 'INVALID_ARGUMENT' }, yaml);
          if (kind !== 'invalid') type.parse(object, duplicates);
          else assert.throws(() => type.parse(object, duplicates), { code: 'INVALID_ARGUMENT' }, yaml);
        }
      });
    }
  }

  it('accepts anything for the deduced type', () => {
    for (const yaml of ['{"a": null}', '{"a": ["a", "b"]}', '{"a": {"b": [], "c": 2, "d": {"f": "string"}}}'])
      deducedType.parse(read(yaml));
  });

  it('reports a schema that overrides the relationship of a scalar', () => {
    const schema = {
      types: [
        {
          name: 'type',
          map: { fields: [{ name: 'field', type: { scalar: 'numeric', elementRelationship: 'atomic' } }] },
        },
      ],
    };
    const type = new ParseableType(readSchema(schema), { namedType: 'type' });
    assert.throws(() => type.parse({ field: 1 }), {
      message: '.field: schema error: no type found matching: inlined type',
    });
  });
});

describe('toFieldSet', () => {
  table(tables.fields, (type, { object = '', set }) => {
    assert.equal(type.parse(read(object), duplicates).toFieldSet().toString(), text(set), object);
  });
});

describe('compare', () => {
  table(tables.compare, (type, { lhs = '', rhs = '', added, modified, removed }) => {
    const left = type.parse(read(lhs), duplicates);
    const right = type.parse(read(rhs), duplicates);
    const there = left.compare(right);
    const back = right.compare(left);
    assert.deepEqual(
      [there.added, there.modified, there.removed, back.added, back.modified, back.removed].map(String),
      [added, modified, removed, removed, modified, added].map(text),
      `${lhs} -> ${rhs}`,
    );
  });
});

describe('merge', () => {
  table(tables.merge, (type, { lhs = '', rhs = '', out = '' }) => {
    const merged = type.parse(read(lhs), duplicates).merge(type.parse(read(rhs)));
    assert.ok(equalValues(merged.value, read(out)), `${lhs} + ${rhs} = ${JSON.stringify(merged.value)}`);
  });

  it('needs values of the same type', () => {
    const schema = readSchema({
      types: [
        { name: 'a', scalar: 'untyped' },
        { name: 'b', scalar: 'untyped' },
      ],
    });
    const [a, b] = ['a', 'b'].map((namedType) => new ParseableType(schema, { namedType }).parse(1));
    assert.throws(() => a?.merge(b!), { message: 'expected objects of the same type, but got a and b' });
    assert.throws(() => a?.compare(deducedType.parse(1)), {
      message: 'expected objects with types from the same schema',
    });
  });
});

describe('removeItems', () => {
  table(tables.remove, (type, { object = '', set = '', out = '' }) => {
    const left = type.parse(read(object)).removeItems(FieldSet.fromFieldsV1(JSON.parse(set)));
    assert.ok(equalValues(left.value, read(out)), `${object} - ${set} = ${JSON.stringify(left.value)}`);
  });
});

it('orders and prints values like the original', () => {
  // The values of value/less_test.go, and some more.
  const values = [
    ...[1.14, 3.14, 1, 2, 0, -1, 1e21, 0.1, 1e-7, 9007199254740993n, 9007199254740992n, 1234567890123456789n],
    ...['aoeu', 'b-12', 'b-9', 'folate', '', '"é"\n', '\ud83d\ude00', '\uffee', true, false, null],
    ...[[], [1], [2], [1, 1], ['a', null], [[]], {}, { carotine: 1 }, { carotine: 2 }, { ethanol: 1 }],
    ...[
      { ethanol: 1, carotine: 2 },
      { carotine: 1, ethanol: 1 },
      { a: null },
      { a: { b: [1, 'x'] } },
      { b: 1 },
    ],
  ];
  const [answer] = originalAnswers('smd/values', [{ op: 'values', p: values }], '/opt/oracle/bin/oracle-smd');
  assert.ok(answer);
  const { order, texts } = answer.result as { order: number[][]; texts: string[] };
  values.forEach((a, i) => {
    values.forEach((b, j) => {
      const message = `${valueText(a)} <=> ${valueText(b)}`;
      assert.equal(Math.sign(compareValues(a, b)), order[i]?.[j], message);
      assert.equal(equalValues(a, b), order[i]?.[j] === 0, message);
    });
    // The original prints maps with several keys in any order.
    if (JSON.stringify(a ?? null, (_, v) => (typeof v === 'bigint' ? 0 : v)).split(':').length < 3)
      assert.equal(valueText(a), texts[i]);
  });
});
