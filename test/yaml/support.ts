/** Compares the YAML module with the original, see test/fixtures/yaml/README.md. */
import assert from 'node:assert/strict';
import { askOracle, type OracleAnswer, type OracleCall } from '../../scripts/oracle.ts';
import { isArgoError } from '../../src/errors.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { originalAnswers } from '../support/conformance.ts';

/** What a call returned as JSON, or `error: ` and the message. */
export function outcomeOf(call: () => unknown): string {
  try {
    return stringifyJson(call());
  } catch (error) {
    assert.ok(isArgoError(error, 'YAML_INVALID'), error instanceof Error ? error.stack : String(error));
    return `error: ${error.message}`;
  }
}

const outcomeInGo = ({ result, error }: OracleAnswer): string =>
  error === undefined ? stringifyJson(result ?? []) : `error: ${error}`;

/** Go walks through a map in random order, so that a few answers are not always the same. */
function mayAnswer(call: OracleCall, outcome: string): boolean {
  const answers = askOracle(Array.from({ length: 200 }, () => call));
  return answers.some((answer) => outcomeInGo(answer) === outcome);
}

/** Go sorts a key that is not valid UTF-8 by its bytes, which are not in the result any more. */
function hasSameValues(actual: string, expected: string): boolean {
  if (!expected.includes('\ufffd') || expected.startsWith('error') || actual.startsWith('error'))
    return false;
  const normalize = (outcome: string): string =>
    stringifyJson([parseJson(outcome)].flat().map((json) => parseJson(json as string)));
  return normalize(actual) === normalize(expected);
}

/** Requires that `run` has the same result or error for every text as the operation `op` of the original. */
export function assertLikeOriginal(
  answers: readonly OracleAnswer[],
  op: string,
  texts: readonly string[],
  run: (text: string) => unknown,
  isAccepted: (actual: string, expected: string) => boolean = () => false,
): void {
  const wrong: string[] = [];
  texts.forEach((p, i) => {
    const actual = outcomeOf(() => run(p));
    const answer = answers[i];
    assert.ok(answer);
    const expected = outcomeInGo(answer);
    if (actual === expected || hasSameValues(actual, expected) || isAccepted(actual, expected)) return;
    if (process.env.SEED && mayAnswer({ op, p }, actual)) return;
    wrong.push(`${JSON.stringify(p)}\n  got  ${actual}\n  want ${expected}`);
  });
  assert.equal(wrong.length, 0, `${wrong.length} differ, first:\n${wrong.slice(0, 5).join('\n')}`);
}

/** The answers of the original to one operation. Recorded ones if `name` is given, or else fresh ones. */
export function answersTo(op: string, texts: readonly string[], name?: string): OracleAnswer[] {
  const calls = texts.map((p) => ({ op, p }));
  return name === undefined ? askOracle(calls) : originalAnswers(name, calls);
}
