/** Compares results and errors with those of go-jsonnet v0.22.0, see test/fixtures/jsonnet/README.md. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateJsonnet, JsonnetError, memoryImporter } from '../../src/jsonnet/index.ts';
import { createRunner, loadFixture, type UpstreamSuite } from './upstream-suites.ts';

const suites = loadFixture<Record<string, UpstreamSuite>>('upstream.json.gz');

/** Programs that fail like the original but with another text. The README explains the differences. */
const OTHER_TEXT: ReadonlyMap<string, RegExp> = new Map([
  // One stack frame less at the very end, exactly at the limit.
  ['error.recursive_object_non_term', /^RUNTIME ERROR: max stack frames exceeded\.\n/],
  // The original does not limit the nesting of the source.
  ['error.parse.deep_array_nesting', /Expressions are nested more than 500 levels deep/],
  // The YAML parsers describe syntax errors in their own words.
  [
    'error.std_parseYaml1',
    /^RUNTIME ERROR: failed to parse YAML: error converting YAML to JSON: yaml: line \d/,
  ],
]);

const EXPECTED_COUNTS: Readonly<Record<string, readonly [succeed: number, fail: number]>> = {
  'go-jsonnet testdata': [492, 226],
  'jsonnet test_suite': [70, 103],
  'jsonnet examples': [21, 0],
};

for (const [name, suite] of Object.entries(suites)) {
  const run = createRunner(name, suite);
  const failing = suite.cases.filter(({ fails }) => fails);
  const succeeding = suite.cases.filter(({ fails }) => !fails);

  test(`${name}: outputs`, () => {
    assert.equal(succeeding.length, EXPECTED_COUNTS[name]?.[0]);
    for (const program of succeeding) {
      const { fails, output } = run(program);
      assert.equal(fails, false, `${program.name}: ${JSON.stringify(output)}`);
      assert.deepEqual(output, program.expected, program.name);
    }
  });

  test(`${name}: errors with stack traces`, () => {
    assert.equal(failing.length, EXPECTED_COUNTS[name]?.[1]);
    for (const program of failing) {
      const { fails, output } = run(program);
      assert.equal(fails, true, `${program.name} succeeds`);
      const other = OTHER_TEXT.get(program.name);
      if (other === undefined) assert.equal(output, program.expected, program.name);
      else assert.match(output as string, other, program.name);
    }
  });
}

type Case = [program: string, expected: string | { error: string } | { crash: true }];

const OTHER_STD_TEXT: ReadonlyMap<string, RegExp> = new Map([
  ['std.parseYaml(":")', /unsupported map key of type: null/],
  ['std.parseYaml("@")', /yaml: line 1: end of the stream or a document separator is expected/],
  ['std.parseYaml("`")', /yaml: line 1: end of the stream or a document separator is expected/],
  ['std.parseYaml("NULL: 1x\\n")', /unsupported map key of type: null/],
  // One stack frame less at the very end, exactly at the limit.
  [
    'local f(n) = if n == 0 then 0 else 1 + f(n - 1); f(600)',
    /^RUNTIME ERROR: max stack frames exceeded\.\n/,
  ],
]);

function checkCases(cases: readonly Case[]): void {
  const importer = memoryImporter(new Map());
  for (const [program, expected] of cases) {
    let result: string | { error: string };
    try {
      result = evaluateJsonnet('case', program, { importer });
    } catch (error) {
      assert.ok(error instanceof JsonnetError, `${program}: ${error}`);
      result = { error: error.format({ maxTrace: 0 }) };
    }
    const other = OTHER_STD_TEXT.get(program);
    if (typeof expected === 'object' && 'crash' in expected) {
      // go-jsonnet reports an internal error.
      assert.ok(typeof result === 'object', `${program} succeeds`);
    } else if (other !== undefined && typeof result === 'object') {
      assert.match(result.error, other, program);
    } else {
      assert.deepEqual(result, expected, program);
    }
  }
}

test('the standard library, the operators and the syntax', () => {
  const cases = loadFixture<Case[]>('std.json.gz');
  assert.ok(cases.length > 8000);
  checkCases(cases);
});

test('random programs', () => {
  const cases = loadFixture<Case[]>('random.json.gz');
  assert.ok(cases.length > 2500);
  checkCases(cases);
});
