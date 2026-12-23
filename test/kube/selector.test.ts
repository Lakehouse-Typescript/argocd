import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LabelSelector } from '../../src/api/types.ts';
import { isArgoError } from '../../src/errors.ts';
import { parseSelector, selectorOf } from '../../src/kube/selector.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

type Case = { Text?: string; Object?: LabelSelector; Sets: Record<string, string>[] };

const random = new Random(SEED);
const KEYS = ['app', 'tier', 'n', 'example.com/x', 'in', 'notin', 'a/b/c', 'Bad.Com/x', '-x', 'x'.repeat(64)];
const VALUES = ['web', 'a', '', '5', '10', '-3', '9223372036854775808', 'in', 'x_y.z', '-bad', 'ü'];
const usualKey = (): string => (random.chance(0.96) ? random.pick(KEYS.slice(0, 5)) : random.pick(KEYS));
const usualValue = (): string =>
  random.chance(0.97) ? random.pick(VALUES.slice(0, 6)) : random.pick(VALUES);
const list = <T>(limit: number, item: () => T): T[] => Array.from({ length: random.int(limit) }, item);

function requirementText(): string {
  const key = usualKey();
  const space = random.pick(['', '', ' ', '  ', '\t']);
  const operator = random.pick(['=', '==', '!=', '<', '>', ' in ', ' notin ', '!', '']);
  if (operator === '') return `${space}${key}`;
  if (operator === '!') return `!${space}${key}`;
  if (operator.startsWith(' ')) {
    return `${key}${operator}(${space}${list(4, usualValue).join(random.pick([',', ', ', ' ,']))})`;
  }
  return `${key}${space}${operator}${space}${usualValue()}`;
}

function selectorText(): string {
  const text = list(4, requirementText).join(random.pick([',', ',', ', ', ',,']));
  if (random.chance(0.85)) return text;
  const at = random.int(text.length + 1);
  return (
    text.slice(0, at) + random.pick(['(', ')', '!', '=', ',', ' ', 'x', '<']) + text.slice(at + random.int(2))
  );
}

const cases: Case[] = Array.from({ length: 4000 }, (_, i) => {
  const Sets = Array.from({ length: 5 }, () => Object.fromEntries(list(4, () => [usualKey(), usualValue()])));
  if (i % 4 !== 0) return { Text: selectorText(), Sets };
  const selector: LabelSelector = {
    ...(random.chance(0.6)
      ? { matchLabels: Object.fromEntries(list(3, () => [usualKey(), usualValue()])) }
      : {}),
    matchExpressions: list(3, () => ({
      key: usualKey(),
      operator: random.pick(['In', 'NotIn', 'Exists', 'DoesNotExist'] as const),
      ...(random.chance(0.6) ? { values: list(3, usualValue) } : {}),
    })),
  };
  return { Object: selector, Sets };
});

test('selectors parse, print and match like in Kubernetes', () => {
  const answers = originalAnswers(
    'kube/selector',
    cases.map((p) => ({ op: 'selector', p })),
    '/opt/oracle/bin/oracle-comparison',
  );
  let failures = 0;
  for (const [i, { Text, Object: object, Sets }] of cases.entries()) {
    const context = JSON.stringify(Text ?? object);
    let actual: unknown;
    try {
      const selector = object ? selectorOf(object) : parseSelector(Text ?? '');
      actual = {
        text: selector.toString(),
        matches: Sets.map((set) => selector.matches(set)),
        empty: selector.isEmpty,
      };
    } catch (error) {
      assert.ok(isArgoError(error, 'INVALID_ARGUMENT'), String(error));
      const expected = answers[i]?.error;
      assert.ok(expected, `the original accepts ${context}: ${error.message}`);
      // The original looks at the labels of an object in random order.
      if (Object.keys(object?.matchLabels ?? {}).length < 2) assert.equal(error.message, expected, context);
      failures++;
      continue;
    }
    assert.equal(answers[i]?.error, undefined, context);
    assert.deepEqual(actual, answers[i]?.result, context);
  }
  assert.ok(failures > 100 && failures < cases.length / 2, `${failures} failures`);
});
