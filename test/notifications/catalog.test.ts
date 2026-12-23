/** Every trigger and template of the catalog of Argo CD, compared with the original. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { notificationType } from '../../src/notifications/services/notification.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { originalAnswers } from '../support/conformance.ts';
import {
  answerOf,
  apiOf,
  appOf,
  CONTEXT,
  forOracle,
  guestbook,
  ORACLE,
  surroundings,
  type World,
} from './support.ts';

/** `notifications_catalog/install.yaml` of Argo CD 3.6.7. */
const CATALOG = new URL('../fixtures/notifications/catalog.yaml', import.meta.url);
const { data } = parseYaml(readFileSync(CATALOG, 'utf8')) as { data: Record<string, string> };

const { status, spec, metadata } = guestbook;
const operation = (phase: string, more: object = {}): object => ({
  ...status,
  operationState: { ...status.operationState, phase, ...more },
});
const { source: _, ...withoutSource } = spec;

const APPS: Record<string, object> = {
  'an application that is healthy': guestbook,
  'an application that is new': { ...guestbook, status: undefined },
  'an application with an old revision': operationApp(
    operation('Succeeded', { syncResult: { revision: 'b'.repeat(40) } }),
  ),
  'an application that is being deleted': {
    ...guestbook,
    metadata: { ...metadata, deletionTimestamp: '2024-05-01T10:00:00Z' },
  },
  'an application with several sources': {
    ...guestbook,
    spec: {
      ...withoutSource,
      sources: [{ repoURL: 'https://example.com/a.git' }, { repoURL: 'https://example.com/"b"' }],
    },
    status: { ...status, sync: { status: 'Synced', revisions: ['a', 'b'] } },
  },
  'an application with conditions': operationApp({
    ...status,
    sync: { status: 'Unknown' },
    health: { status: 'Degraded' },
    conditions: [
      { type: 'ComparisonError', message: 'failed to load "x"', lastTransitionTime: '2024-05-01T10:00:00Z' },
      { type: 'SyncError', message: 'a <b>' },
    ],
  }),
  'an application that is syncing': operationApp(operation('Running', { finishedAt: undefined })),
  'an application that failed to sync': operationApp(
    operation('Failed', { message: 'one or more "objects"\nfailed' }),
  ),
  'an application with an error': operationApp(operation('Error')),
};
function operationApp(changed: object): object {
  return { ...guestbook, status: changed };
}

const SERVICES = ['slack', 'teams', 'email', 'teams-workflows', 'webhook'];

const keysOf = (kind: string): string[] =>
  Object.keys(data)
    .filter((key) => key.startsWith(`${kind}.`))
    .map((key) => key.slice(kind.length + 1));

describe('the catalog', () => {
  const triggers = keysOf('trigger');
  const templates = keysOf('template');
  const worlds = Object.entries(APPS).map(([name, app]): [string, World] => [
    name,
    { ...surroundings, app: JSON.parse(JSON.stringify(app)) as object, data: { ...data, context: CONTEXT } },
  ]);
  const triggerCases = worlds.flatMap(([app, world]) => triggers.map((trigger) => ({ app, world, trigger })));
  const templateCases = worlds.flatMap(([app, world]) =>
    templates.flatMap((template) => SERVICES.map((service) => ({ app, world, template, service }))),
  );
  const expected = originalAnswers(
    'notifications/catalog',
    [
      ...triggerCases.map(({ world, trigger }) => ({
        op: 'trigger',
        p: { world: forOracle(world), trigger },
      })),
      ...templateCases.map(({ world, template, service }) => ({
        op: 'format',
        p: { world: forOracle(world), templates: [template], service, recipient: 'r' },
      })),
    ],
    ORACLE,
  );
  const signal = AbortSignal.timeout(20_000);
  assert.ok(triggers.length >= 8 && templates.length >= 8);

  for (const [app, world] of worlds) {
    const api = apiOf(world);
    it(`evaluates the triggers for ${app}`, async () => {
      for (const [index, { app: name, trigger }] of triggerCases.entries()) {
        if (name !== app) continue;
        const answer: OracleAnswer = await answerOf(async () => {
          const results = await api.runTrigger(trigger, appOf(world), signal);
          return results.map(({ key, oncePer, templates: names, isTriggered }) => ({
            Key: key,
            OncePer: oncePer,
            Templates: names,
            Triggered: isTriggered,
          }));
        });
        assert.deepEqual(answer, expected[index], trigger);
      }
    });
    it(`renders the templates for ${app}`, async () => {
      for (const [index, { app: name, template, service }] of templateCases.entries()) {
        if (name !== app) continue;
        const destination = { service, recipient: 'r' };
        const answer = await answerOf(async () =>
          notificationType.write(await api.format(appOf(world), [template], destination, signal)),
        );
        assert.deepEqual(answer, expected[triggerCases.length + index], `${template} for ${service}`);
      }
    });
  }
});
