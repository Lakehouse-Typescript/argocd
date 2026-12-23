import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import { ResourceStore } from '../../src/application/store.ts';
import { createBadgeHandler } from '../../src/badge/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { serverAnswers } from './oracle.ts';
import { openSettings, serve } from './support.ts';

interface Answer {
  Code: number;
  Headers?: Record<string, string[]>;
  Body: string;
}

interface World {
  Config: Record<string, string>;
  Namespaces: string[];
  Apps: Application[];
  Queries: string[];
}

const appOf = (
  name: string,
  health: string,
  sync: string,
  { namespace = 'argocd', project = 'default', ...result }: Record<string, unknown> = {},
): Application =>
  ({
    metadata: { name, namespace },
    spec: { project, destination: {} },
    status: {
      health: { status: health },
      sync: { status: sync },
      operationState: { operation: {}, phase: 'Succeeded', startedAt: null, syncResult: result },
    },
  }) as unknown as Application;

/** The applications of `badge_test.go`, and some that are in bad shape. */
const APPS: Application[] = [
  appOf('test-app', 'Healthy', 'Synced', { revision: 'aa29b85' }),
  appOf('long-revision', 'Progressing', 'OutOfSync', { revision: 'aa29b85ababababababab' }),
  appOf('several', 'Missing', 'Synced', { revision: 'aaaaaaaa', revisions: ['bbbbbbbbbb', 'cccccccc'] }),
  appOf('short', 'Suspended', 'Unknown', { revision: 'main' }),
  appOf('escapes', '<b>&"\'', '</text><script>', { revision: '<i>"&\'' }),
  { ...appOf('new', '', ''), status: undefined } as unknown as Application,
  appOf('test.application-0', 'Healthy', 'Synced', { project: 'dots' }),
  appOf('an-application-with-a-rather-long-name', 'Degraded', 'OutOfSync', {
    project: 'bad',
    revision: 'abc1234',
  }),
  appOf('elsewhere', 'Healthy', 'OutOfSync', { namespace: 'team-a', revision: '0123456789' }),
  appOf('hidden', 'Healthy', 'Synced', { namespace: 'secret' }),
];

const VALUES: Record<string, readonly string[]> = {
  name: [...APPS.map(({ metadata }) => metadata.name ?? ''), 'missing', 'foo_bar', '', 'a..b', 'UPPER'],
  namespace: ['argocd', 'team-a', 'team-b', 'secret', '', 'a.b', 'x'.repeat(64)],
  project: ['default', 'bad', 'dots', 'unknown', '', 'test$project', 'Default'],
  revision: ['true', 'TRUE', 'false', ''],
  keepFullRevision: ['true', 'false', 'True'],
  showAppName: ['true', 'false', 'True'],
  width: ['500', '100', '+300', 'wide', '', '1000000', '99999999999999999999999'],
};

function queriesOf(random: Random, count: number): string[] {
  const parameter = (name: string): string =>
    `${name}=${encodeURIComponent(random.pick(VALUES[name] ?? ['']))}`;
  return Array.from({ length: count }, () =>
    Object.keys(VALUES)
      .flatMap((name) => {
        if (!random.chance(name === 'name' ? 0.8 : 0.35)) return [];
        return random.chance(0.15) ? [parameter(name), parameter(name)] : [parameter(name)];
      })
      .join('&'),
  );
}

/** Spaces between the parts of the image have no meaning. */
const withoutSpaces = (svg: string): string => svg.replace(/\s+/g, '').replace(/base64,[^"]*/, 'base64,');

const worlds: World[] = [
  {
    Config: { 'statusbadge.enabled': 'true' },
    Namespaces: ['team-*'],
    Apps: APPS,
    Queries: queriesOf(new Random(SEED), 400),
  },
  { Config: {}, Namespaces: [], Apps: APPS, Queries: queriesOf(new Random(SEED + 1), 20) },
];

test('badges are those of the original', async (t) => {
  const answers = serverAnswers(
    'badge',
    worlds.map((world) => ({ op: 'badge', p: world })),
  );
  for (const [index, { Config, Namespaces, Apps, Queries }] of worlds.entries()) {
    const expected = answers[index]?.result as Answer[];
    const { settings } = await openSettings(t, { Data: Config });
    const applications = new ResourceStore<Application>();
    applications.apply({ type: 'SYNC', objects: Apps });
    const options = { settings, applications, namespace: 'argocd', applicationNamespaces: Namespaces };
    const url = await serve(t, createBadgeHandler(options));
    for (const [at, query] of Queries.entries()) {
      const response = await fetch(`${url}/api/badge?${query}`);
      const { Code, Headers = {}, Body } = expected[at] as Answer;
      assert.equal(response.status, Code, query);
      assert.equal(withoutSpaces(await response.text()), withoutSpaces(Body), query);
      for (const [name, values] of Object.entries(Headers))
        assert.equal(response.headers.get(name), values.join(', '), query);
    }
  }
});
