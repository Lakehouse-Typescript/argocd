import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ResourceIgnoreDifferences, ResourceOverride } from '../../src/api/types.ts';
import { type ObjectPair, type StateDiffOptions, stateDiffs } from '../../src/controller/state-diff.ts';
import { cloneJson, equalJson, parseJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { LABEL_KEY, randomPair } from '../support/pair-generator.ts';

const random = new Random(SEED);

type Case = {
  pairs: ObjectPair[];
  ignores: ResourceIgnoreDifferences[];
  overrides: Record<string, ResourceOverride>;
  aggregated: boolean;
  labelkey: string;
  trackingmethod: string;
};

const cases: Case[] = Array.from({ length: 600 }, () => {
  const ignores: ResourceIgnoreDifferences[] = [];
  return {
    pairs: Array.from({ length: 1 + random.int(4) }, () => randomPair(random, ignores)),
    ignores,
    overrides: {},
    aggregated: random.chance(0.5),
    labelkey: LABEL_KEY,
    trackingmethod: random.pick(['annotation', 'label', 'annotation+label', '']),
  };
});

const optionsOf = (entry: Case): StateDiffOptions => ({
  ignoreDifferences: entry.ignores,
  overrides: new Map(Object.entries(entry.overrides)),
  ignoreAggregatedRoles: entry.aggregated,
  appLabelKey: entry.labelkey,
  trackingMethod: entry.trackingmethod,
});

describe('state diffs', () => {
  it('finds the same differences as the original', async () => {
    const answers = originalAnswers(
      'controller/state-diff',
      cases.map((p) => ({ op: 'stateDiffs', p })),
      '/opt/oracle/bin/oracle-comparison',
    );
    let failures = 0;
    let skipped = 0;
    for (const [i, entry] of cases.entries()) {
      const before = cloneJson(entry.pairs);
      const answer = answers[i]!;
      try {
        const diffs = await stateDiffs(entry.pairs, optionsOf(entry));
        // The original gives up on lists that have the same merge key twice or an item without one.
        if (/doesn't match \$setElementOrder|does not contain declared merge key/.test(answer.error ?? '')) {
          skipped++;
          continue;
        }
        assert.ok(!answer.error, `case ${i}: the original fails: ${answer.error}`);
        const actual = diffs.map(({ modified, normalizedLive, predictedLive }) => ({
          modified,
          live: parseJson(normalizedLive),
          predicted: parseJson(predictedLive),
        }));
        assert.ok(equalJson(actual, answer.result), `case ${i}: ${differences(actual, answer.result)}`);
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        assert.ok(answer.error, `case ${i}: only we fail: ${error}`);
        failures++;
      }
      assert.deepEqual(entry.pairs, before);
    }
    assert.ok(skipped < cases.length / 50, `${skipped} cases with lists that the original cannot merge`);
    assert.ok(failures < cases.length / 4, `${failures} cases failed on both sides`);
  });

  it('takes over cached results of unchanged objects', async () => {
    const live = (resourceVersion: string): KubernetesObject => ({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'a', namespace: 'x', resourceVersion },
      data: { a: '1' },
    });
    const { metadata: _, ...rest } = live('1');
    const target = { ...rest, metadata: { name: 'a', namespace: 'x' } };
    const cached = [
      {
        kind: 'ConfigMap',
        name: 'a',
        namespace: 'x',
        resourceVersion: '1',
        modified: true,
        normalizedLiveState: '{"cached":1}',
        predictedLiveState: '{"cached":2}',
      },
    ];
    const options = { ...optionsOf(cases[0]!), ignoreDifferences: [], cached };
    const diffs = await stateDiffs([{ target, live: live('1') }], options);
    assert.deepEqual(diffs, [
      { modified: true, normalizedLive: '{"cached":1}', predictedLive: '{"cached":2}' },
    ]);
    const [changed] = await stateDiffs([{ target, live: live('2') }], options);
    assert.equal(changed?.modified, false);
  });
});
