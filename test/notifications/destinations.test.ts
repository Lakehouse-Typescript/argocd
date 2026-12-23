/** Who gets notifications: subscriptions in the settings and in annotations, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stringifyJson } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { addAnnotationDestinations } from '../../src/notifications/annotations.ts';
import { addGlobalDestinations, Destinations } from '../../src/notifications/destinations.ts';
import { addLegacyDestinations } from '../../src/notifications/legacy.ts';
import type { Destination } from '../../src/notifications/services/service.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { apiOf, guestbook, ORACLE } from './support.ts';

interface Case {
  name: string;
  data?: Record<string, string>;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  project?: Record<string, string>;
}

const PREFIX = 'notifications.argoproj.io';
const LEGACY = 'recipients.argocd-notifications.argoproj.io';
const list = (trigger: string): string =>
  `- ${trigger}\n  destinations:\n    - service: slack\n      recipients: [recipient-1, recipient-2]`;
const triggers = { defaultTriggers: '[trigger-a, trigger-b, trigger-c]' };
const serviceTriggers = { ...triggers, 'defaultTriggers.slack': '[trigger-d, trigger-e]' };

// The first cases are those of the original's tests.
const CASES: Case[] = [
  { name: 'trigger and service', annotations: { [`${PREFIX}/subscribe.my-trigger.slack`]: 'my-channel' } },
  { name: 'empty trigger', data: triggers, annotations: { [`${PREFIX}/subscribe..slack`]: 'my-channel' } },
  { name: 'default triggers', data: triggers, annotations: { [`${PREFIX}/subscribe.slack`]: 'my-channel' } },
  {
    name: 'default triggers of the service',
    data: serviceTriggers,
    annotations: { [`${PREFIX}/subscribe.slack`]: 'my-channel' },
  },
  { name: 'no default triggers', annotations: { [`${PREFIX}/subscribe.slack`]: 'my-channel' } },
  { name: 'list', annotations: { [`${PREFIX}/subscriptions`]: list('trigger: [t1, t2]') } },
  {
    name: 'list without triggers',
    data: triggers,
    annotations: { [`${PREFIX}/subscriptions`]: list('trigger: []') },
  },
  {
    name: 'list without triggers for a service',
    data: serviceTriggers,
    annotations: { [`${PREFIX}/subscriptions`]: list('trigger: []') },
  },
  { name: 'list without destinations', annotations: { [`${PREFIX}/subscriptions`]: '- trigger: [a, b]' } },
  { name: 'empty list', annotations: { [`${PREFIX}/subscriptions`]: '' } },
  { name: 'list with nothing', annotations: { [`${PREFIX}/subscriptions`]: '- {}\n- null' } },
  { name: 'invalid list', annotations: { [`${PREFIX}/subscriptions`]: 'a: b' } },
  { name: 'broken list', annotations: { [`${PREFIX}/subscriptions`]: '- {{' } },
  {
    name: 'list that is partly invalid',
    annotations: {
      [`${PREFIX}/subscriptions`]:
        '- trigger: [a]\n  destinations: [{service: x, recipients: [r]}]\n- trigger: x',
    },
  },
  {
    name: 'several lists',
    annotations: {
      [`${PREFIX}/subscriptions.a`]: list('trigger: [t1]'),
      [`${PREFIX}/subscriptions-b`]: list('trigger: [t1, t2]'),
    },
  },
  { name: 'no recipient', annotations: { [`${PREFIX}/subscribe.t.github`]: '' } },
  { name: 'empty recipients', annotations: { [`${PREFIX}/subscribe.t.slack`]: ' ; ;' } },
  { name: 'several recipients', annotations: { [`${PREFIX}/subscribe.t.slack`]: ' a; b ;;c,d; a' } },
  { name: 'more parts', annotations: { [`${PREFIX}/subscribe.t.slack.more`]: 'a' } },
  { name: 'nothing after the prefix', data: triggers, annotations: { [`${PREFIX}/subscribe.`]: 'a' } },
  { name: 'trigger without a service', annotations: { [`${PREFIX}/subscribe.t.`]: 'a' } },
  {
    name: 'annotations of the project',
    project: { [`${PREFIX}/subscribe.t.slack`]: 'a' },
    annotations: { [`${PREFIX}/subscribe.t.slack`]: 'a;b' },
  },
  { name: 'old annotation', project: { [`my-trigger.${LEGACY}`]: 'slack:my-channel' } },
  {
    name: 'old annotation with default triggers',
    data: triggers,
    project: { [LEGACY]: 'slack:my-channel, email:x' },
  },
  {
    name: 'old annotation of a service',
    data: serviceTriggers,
    project: { [`t.${LEGACY}`]: 'slack:a:b,,x' },
  },
  { name: 'old annotation with more dots', project: { [`a.b..${LEGACY}`]: 'slack:x' } },
  { name: 'old annotation of an application', annotations: { [`my-trigger.${LEGACY}`]: 'slack:my-channel' } },
  {
    name: 'global subscriptions',
    data: {
      subscriptions:
        '- recipients: [slack:test, webhook:github:x]\n  triggers: [on-a, on-b]\n  selector: test=true,env in (a, b)\n- recipients: [email:x, slack:test]\n- recipients: [slack:none]\n  selector: "!test"\n- triggers: [t]',
      defaultTriggers: '[on-a, on-c]',
      'defaultTriggers.slack': '[on-d]',
    },
    labels: { test: 'true', env: 'b' },
  },
];

function randomCase(random: Random, index: number): Case {
  const some = (words: readonly string[]): string[] => words.filter(() => random.chance(0.4));
  const names = ['t1', 't2', 'slack', '', 'a.b'];
  const recipients = ['a', 'b ', '', 'slack:c', 'c:d:e'];
  const annotations = (): Record<string, string> => ({
    ...(random.chance(0.6)
      ? { [`${PREFIX}/subscribe.${random.pick(names)}.${random.pick(names)}`]: some(recipients).join(';') }
      : {}),
    ...(random.chance(0.6)
      ? { [`${PREFIX}/subscribe.${random.pick(names)}`]: some(recipients).join(';') }
      : {}),
    ...(random.chance(0.5)
      ? {
          [`${PREFIX}/subscriptions`]: JSON.stringify([
            {
              trigger: some(names),
              destinations: [{ service: random.pick(names), recipients: some(recipients) }],
            },
          ]),
        }
      : {}),
    ...(random.chance(0.4) ? { [`${random.pick(names)}.${LEGACY}`]: some(recipients).join(',') } : {}),
  });
  return {
    name: `random case ${index}`,
    data: {
      ...(random.chance(0.6) ? { defaultTriggers: JSON.stringify(some(names)) } : {}),
      ...(random.chance(0.4) ? { 'defaultTriggers.slack': JSON.stringify(some(names)) } : {}),
      subscriptions: JSON.stringify([
        {
          triggers: some(names),
          recipients: some(recipients),
          selector: random.pick(['', 'a=b', 'a!=b', '!a']),
        },
      ]),
    },
    labels: random.chance(0.5) ? { a: random.pick(['b', 'c']) } : {},
    annotations: annotations(),
    project: annotations(),
  };
}

/**
 * The oracle's answer has the destinations of a trigger in a random order, as it reads maps. Depending on that order,
 * other annotations lead to more destinations with recipients of the annotation before, but without a service.
 */
const sorted = (destinations: unknown): unknown =>
  Object.fromEntries(
    Object.entries((destinations ?? {}) as Record<string, Destination[]>)
      .map(([trigger, items]) => [trigger, items.filter(({ service }) => service !== '')] as const)
      .filter(([, items]) => items.length > 0)
      .map(([trigger, items]) => [trigger, items.map((item) => stringifyJson(item)).sort()]),
  );

describe('destinations', () => {
  const random = new Random(SEED);
  const cases = [...CASES, ...Array.from({ length: 150 }, (_, index) => randomCase(random, index))];
  const expected = originalAnswers(
    'notifications/destinations',
    cases.map(({ data = {}, labels = {}, annotations = {}, project = {} }) => ({
      op: 'destinations',
      p: { world: { data, app: guestbook }, labels, annotations, project },
    })),
    ORACLE,
  );
  for (const [index, { name, data = {}, labels = {}, annotations = {}, project = {} }] of cases.entries()) {
    it(name, () => {
      const { config } = apiOf({ data, app: guestbook });
      const destinations = new Destinations();
      addGlobalDestinations(destinations, config.subscriptions, config.defaultTriggers, labels);
      addAnnotationDestinations(destinations, annotations, config, silentLogger);
      addAnnotationDestinations(destinations, project, config, silentLogger);
      addLegacyDestinations(destinations, project, config);
      const actual = [...destinations].map(([trigger, items]) => [
        trigger,
        items.map(({ service, recipient }) => ({ recipient, service })),
      ]);
      assert.deepEqual(sorted(Object.fromEntries(actual)), sorted(expected[index]?.result));
    });
  }
});
