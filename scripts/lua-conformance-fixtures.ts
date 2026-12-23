/**
 * Writes test/fixtures/lua/conformance.json.gz: every test of the `resource_customizations` of an Argo CD checkout
 * together with the resources it reads, converted from YAML to JSON.
 *
 * Usage: node scripts/lua-conformance-fixtures.ts /path/to/argo-cd
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { stringifyJson } from '../src/json/index.ts';
import { parseYaml } from '../src/yaml/index.ts';

const checkout = process.argv[2];
if (checkout === undefined) {
  console.error('usage: node scripts/lua-conformance-fixtures.ts /path/to/argo-cd');
  process.exit(2);
}
const root = path.join(checkout, 'resource_customizations');
const fixtures = {
  /** Contents of `health_test.yaml` files by directory. */
  health: {} as Record<string, unknown>,
  /** Contents of `action_test.yaml` files by directory. */
  actions: {} as Record<string, unknown>,
  /** Parsed YAML files by path. */
  files: {} as Record<string, unknown>,
};

function read(file: string): unknown {
  const text = readFileSync(path.join(root, file), 'utf8');
  try {
    return parseYaml(text);
  } catch {
    // Go accepts quoted text whose following lines are not indented enough. Put it on one line.
    const quoted = /(: )'((?:[^']|'')*)'(?=\n)/g;
    return parseYaml(text.replace(quoted, (_, colon, body) => `${colon}'${body.replace(/\s*\n\s*/g, ' ')}'`));
  }
}

/** Adds the resources that the tests refer to. */
function addInputs(dir: string, tests: Record<string, string>[] = []): void {
  for (const test of tests) {
    // Go matches field names regardless of case, and one file relies on it.
    if (test.inputpath !== undefined) {
      test.inputPath = test.inputpath;
      delete test.inputpath;
    }
    for (const name of [test.inputPath, test.expectedOutputPath]) {
      const file = name && path.posix.join(dir, name);
      if (file && existsSync(path.join(root, file))) fixtures.files[file] = read(file);
    }
  }
}

for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
  const dir = path.posix.dirname(file);
  if (file.endsWith('/health.lua')) {
    const test = read(`${dir}/health_test.yaml`) as { tests: [] };
    fixtures.health[dir] = test;
    addInputs(dir, test.tests);
  } else if (file.endsWith('/action_test.yaml')) {
    const test = read(file) as { discoveryTests?: []; actionTests?: [] };
    fixtures.actions[dir] = test;
    addInputs(dir, test.discoveryTests);
    addInputs(dir, test.actionTests);
  }
}

const target = path.join(import.meta.dirname, '../test/fixtures/lua/conformance.json.gz');
writeFileSync(target, gzipSync(stringifyJson(fixtures), { level: 9 }));
console.log(
  `${Object.keys(fixtures.health).length} health tests, ${Object.keys(fixtures.actions).length} action tests, ` +
    `${Object.keys(fixtures.files).length} resources`,
);
