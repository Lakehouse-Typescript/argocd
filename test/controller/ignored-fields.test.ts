import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ResourceIgnoreDifferences } from '../../src/api/types.ts';
import { keepIgnoredFields } from '../../src/controller/ignored-fields.ts';
import { cloneJson, equalJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { LABEL_KEY, randomPair } from '../support/pair-generator.ts';

const random = new Random(SEED);

const budget = (selector: Record<string, string>, metadata = {}): KubernetesObject => ({
  apiVersion: 'policy/v1',
  kind: 'PodDisruptionBudget',
  metadata: { name: 'web', namespace: 'x', ...metadata },
  spec: { selector: { matchLabels: selector } },
});

/** Selectors can only be replaced as a whole, so what is not ignored in them has to be put back. */
function randomBudgets() {
  const labels = (): Record<string, string> =>
    Object.fromEntries(
      ['app', 'tier', 'zone', 'team']
        .filter(() => random.chance(0.6))
        .map((key) => [key, String(random.int(2))]),
    );
  return {
    pairs: [{ target: budget(labels()), live: budget(labels(), { resourceVersion: '1' }) }],
    ignores: [
      {
        group: 'policy',
        kind: 'PodDisruptionBudget',
        jsonPointers: ['app', 'zone']
          .filter(() => random.chance(0.6))
          .map((key) => `/spec/selector/matchLabels/${key}`),
      },
    ],
    labelKey: LABEL_KEY,
    trackingMethod: 'annotation',
  };
}

const cases = Array.from({ length: 600 }, (_, index) => {
  if (index % 6 === 0) return randomBudgets();
  const ignores: ResourceIgnoreDifferences[] = [];
  const pairs = Array.from({ length: 1 + random.int(2) }, () => randomPair(random, ignores));
  return { pairs, ignores, labelKey: LABEL_KEY, trackingMethod: 'annotation' };
});

describe('ignored fields in a sync', () => {
  it('keep their live values like in the original', () => {
    const answers = originalAnswers(
      'controller/ignored-fields',
      cases.map((p) => ({ op: 'keepIgnored', p })),
      '/opt/oracle/bin/oracle-controller',
    );
    const failures: string[] = [];
    let errors = 0;
    for (const [index, entry] of cases.entries()) {
      const { result, error } = answers[index]!;
      const before = cloneJson(entry.pairs);
      let actual: unknown;
      try {
        actual = keepIgnoredFields(entry.pairs, {
          ignoreDifferences: entry.ignores,
          overrides: new Map(),
          ignoreAggregatedRoles: false,
          appLabelKey: entry.labelKey,
          trackingMethod: entry.trackingMethod,
        }).map((target) => target ?? null);
      } catch (cause) {
        errors++;
        if (!error) failures.push(`case ${index}: only we fail: ${cause}`);
        continue;
      }
      assert.deepEqual(entry.pairs, before);
      if (error) failures.push(`case ${index}: only the original fails: ${error}`);
      else if (!equalJson(actual, result))
        failures.push(`case ${index}: ${differences(actual, result).join('\n  ')}`);
    }
    assert.ok(failures.length === 0, `${failures.length} differ:\n${failures.slice(0, 8).join('\n')}`);
    assert.ok(errors < cases.length / 4, `${errors} cases failed on both sides`);
  });
});
