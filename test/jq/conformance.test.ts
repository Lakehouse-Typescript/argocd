/** Compares the interpreter with gojq on the recorded cases of test/fixtures/jq. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileJq, JqError } from '../../src/jq/index.ts';
import { encodeJson } from '../../src/jq/values.ts';

const FIXTURES = new URL('../fixtures/jq/', import.meta.url);
const MAX_OUTPUTS = 200;

type Fixture = [program: string, outputs: string[], kind?: string, message?: string];
type Reviver = (key: string, value: unknown, context: { source: string }) => unknown;

/** Reads JSON with integers beyond 2^53 as bigint. */
const parseExact = (text: string): unknown => {
  const reviver: Reviver = (_key, value, { source }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(source)
      ? BigInt(source)
      : value;
  return (JSON.parse as (text: string, reviver: Reviver) => unknown)(text, reviver);
};

const KINDS: Record<string, string> = { syntax: 'parse', compile: 'compile', runtime: 'run', halt: 'halt' };

function run(program: string, input: unknown): Fixture {
  const outputs: string[] = [];
  try {
    for (const output of compileJq(program).run(input, { timeoutMs: 10_000 })) {
      outputs.push(encodeJson(output));
      if (outputs.length === MAX_OUTPUTS) return [program, outputs, 'more'];
    }
    return [program, outputs];
  } catch (error) {
    if (!(error instanceof JqError)) throw error;
    return [program, outputs, KINDS[error.reason] ?? error.reason, error.message];
  }
}

/** gojq prints a number from `fromjson` as it was spelled, such as `1.0`; here it is just a number. */
const normalizeNumbers = ([program, outputs, ...rest]: Fixture): Fixture => [
  program,
  outputs.map((output) => encodeJson(parseExact(output))),
  ...(rest as [string, string]),
];

/** Programs whose result differs on purpose. */
const KNOWN_DIFFERENCES: readonly [part: string, reason: string][] = [
  ['fact(1000)*1.0', 'a float without a fraction is an integer here, so the product stays exact'],
];

function check(name: string, prepare: (input: unknown) => unknown = (input) => input): void {
  test(`${name} matches gojq`, () => {
    let input: unknown = null;
    let count = 0;
    const mismatches: string[] = [];
    for (const line of readFileSync(new URL(`${name}.jsonl`, FIXTURES), 'utf8').split('\n')) {
      if (line === '') continue;
      if (line.startsWith('{')) {
        input = prepare((parseExact(line) as { i: unknown }).i);
        continue;
      }
      count++;
      const expected = JSON.parse(line) as Fixture;
      const actual = run(expected[0], input);
      if (JSON.stringify(actual) === JSON.stringify(expected)) continue;
      if (JSON.stringify(actual) === JSON.stringify(normalizeNumbers(expected))) continue;
      if (KNOWN_DIFFERENCES.some(([part]) => expected[0].includes(part))) continue;
      const [on, want, got] = [encodeJson(input), JSON.stringify(expected), JSON.stringify(actual)];
      mismatches.push(
        `input ${on.slice(0, 300)}\nwant  ${want.slice(0, 1000)}\ngot   ${got.slice(0, 1000)}\n`,
      );
    }
    assert.equal(
      mismatches.length,
      0,
      `${mismatches.length} mismatches:\n${mismatches.slice(0, 5).join('\n')}`,
    );
    assert.ok(count > 100, 'the fixture has cases');
  });
}

// The dates in the fixtures were made with TZ=UTC.
process.env['TZ'] = 'UTC';

check('cli');
check('jq');
check('functions');
check('math');
check('mutations');
// Argo CD decodes every number as a float.
check('argo', (input) => JSON.parse(encodeJson(input)));
