/** The test tables of go-yaml v2, with the answers of `sigs.k8s.io/yaml`. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringifyJson } from '../../src/json/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { answersTo, assertLikeOriginal } from './support.ts';

const FILE = join(import.meta.dirname, '../fixtures/yaml/go-yaml-tables.json');
const tables = Object.entries(JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, string[]>);
const texts = tables.flatMap(([, table]) => table);
const answers = answersTo('yamlToJSON', texts, 'yaml/go-yaml');

test('the tables are complete', () => {
  assert.deepEqual(Object.fromEntries(tables.map(([name, table]) => [name, table.length])), {
    decoderTests: 4,
    fuzzCrashers: 15,
    mergeTests: 1,
    unmarshalErrorTests: 15,
    unmarshalStrictTests: 6,
    unmarshalTests: 155,
    unmarshalerTests: 8,
  });
});

let start = 0;
for (const [name, table] of tables) {
  const own = answers.slice(start, (start += table.length));
  test(name, () => {
    assertLikeOriginal(own, 'yamlToJSON', table, (text) => stringifyJson(parseYaml(text)));
  });
}
