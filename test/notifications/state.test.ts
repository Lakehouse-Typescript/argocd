/** The annotation that remembers sent notifications, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NOTIFIED_ANNOTATION } from '../../src/notifications/annotations.ts';
import { NotificationsState } from '../../src/notifications/state.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { ORACLE } from './support.ts';

interface Step {
  selfService: boolean;
  namespace: string;
  trigger: string;
  result: { Key: string; Triggered: boolean; OncePer: string; Templates: string[] };
  destination: { service: string; recipient: string };
  notified: boolean;
}

interface Case {
  annotation: string;
  steps: Step[];
}

function randomStep(random: Random): Step {
  const triggered = random.chance(0.7);
  return {
    selfService: random.chance(0.2),
    namespace: random.pick(['argocd', 'team-a']),
    trigger: random.pick(['on-a', 'on-b']),
    result: {
      Key: random.pick(['[0].abc', '[1].def']),
      Triggered: triggered,
      OncePer: random.pick(['', '', 'commit', 'a:b']),
      Templates: ['t'],
    },
    destination: {
      service: random.pick(['slack', 'email']),
      recipient: random.pick(['x', '', 'a@example.com']),
    },
    notified: triggered && random.chance(0.8),
  };
}

const many = (count: number, time: (index: number) => number): string =>
  JSON.stringify(
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`key-${index}`, time(index)])),
  );

/** Times are now for new entries: those of the oracle's run are replaced. */
const withoutTimes = (annotation: string | undefined): unknown =>
  annotation?.replace(/:(\d{10,})(?=[,}])/g, (match, time: string) =>
    Number(time) > 1_700_000_000 ? ':NOW' : match,
  );

describe('the state of notifications', () => {
  const random = new Random(SEED);
  const old = '{"on-a:[0].abc:slack:x":1600000000,"commit:on-a:[0].abc:email:":1500000000}';
  const annotations = ['', '{}', 'null', '[]', '{"a": "b"}', '{"a": 1.5}', '}{', '{"a": null, "b": 5}', old];
  const cases: Case[] = [
    ...annotations.map((annotation) => ({ annotation, steps: [] })),
    ...[100, 101, 150].map((count) => ({
      annotation: many(count, (index) => 1000 + ((index * 7) % 163)),
      steps: [],
    })),
    ...Array.from({ length: 200 }, () => ({
      annotation: random.pick(['', old, many(100, (index) => index + 5)]),
      steps: Array.from({ length: 1 + random.int(8) }, () => randomStep(random)),
    })),
  ];
  const expected = originalAnswers(
    'notifications/state',
    cases.map((p) => ({ op: 'state', p })),
    ORACLE,
  );

  it('changes and annotations are the same', () => {
    for (const [index, { annotation, steps }] of cases.entries()) {
      const state = new NotificationsState({ [NOTIFIED_ANNOTATION]: annotation, other: 'x' });
      const changes = steps.map(({ selfService, namespace, trigger, result, destination, notified }) =>
        state.set(
          selfService ? namespace : undefined,
          trigger,
          {
            key: result.Key,
            isTriggered: result.Triggered,
            oncePer: result.OncePer,
            templates: result.Templates,
          },
          destination,
          notified,
          Date.now(),
        ),
      );
      const { other, [NOTIFIED_ANNOTATION]: written } = state.addTo({
        [NOTIFIED_ANNOTATION]: annotation,
        other: 'x',
      });
      const answer = expected[index]?.result as {
        changes: boolean[];
        annotations: Record<string, string> | null;
      };
      assert.equal(other, 'x');
      assert.deepEqual(changes, answer.changes, `changes of case ${index}`);
      assert.deepEqual(
        withoutTimes(written),
        withoutTimes(answer.annotations?.[NOTIFIED_ANNOTATION]),
        `annotation of case ${index}`,
      );
    }
  });
});
