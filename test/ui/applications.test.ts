import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import {
  comparedRevisions,
  describeRevision,
  isAutoSynced,
  operationOf,
  setHealthOf,
  sourcesOf,
} from '../../src/ui/lib/application.ts';
import {
  type ApplicationQuery,
  countFilters,
  EMPTY_QUERY,
  parseQuery,
  select,
  withFacet,
  writeQuery,
} from '../../src/ui/lib/application-filter.ts';
import { matchesPattern, parseRequirement } from '../../src/ui/lib/selector.ts';
import { applyChanges, byKey } from '../../src/ui/lib/watch.ts';
import { manyApplications } from './support/samples.ts';

const application = (name: string, changes: Partial<Application> = {}): Application => ({
  metadata: { name, namespace: 'argocd', ...changes.metadata },
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/apps.git', path: name, targetRevision: 'main' },
    destination: { server: 'https://kubernetes.default.svc', namespace: name },
    ...changes.spec,
  },
  ...(changes.status ? { status: changes.status } : {}),
  ...(changes.operation ? { operation: changes.operation } : {}),
});

const APPLICATIONS = [
  application('guestbook', {
    metadata: { labels: { team: 'web', tier: 'front' } },
    status: { sync: { status: 'Synced' }, health: { status: 'Healthy' } },
  }),
  application('api', {
    metadata: { labels: { team: 'core' } },
    status: { sync: { status: 'OutOfSync' }, health: { status: 'Degraded' } },
  }),
  application('worker', {
    spec: {
      project: 'jobs',
      destination: { name: 'east', namespace: 'jobs' },
      syncPolicy: { automated: {} },
    },
    status: { sync: { status: 'OutOfSync' }, health: { status: 'Healthy' } },
  }),
];
const names = (query: Partial<ApplicationQuery>, favorites?: ReadonlySet<string>): (string | undefined)[] =>
  select(APPLICATIONS, { ...EMPTY_QUERY, ...query }, favorites).applications.map(
    ({ metadata }) => metadata.name,
  );

describe('select', () => {
  it('sorts by name and turns the order around', () => {
    assert.deepEqual(names({}), ['api', 'guestbook', 'worker']);
    assert.deepEqual(names({ isDescending: true }), ['worker', 'guestbook', 'api']);
  });
  it('puts problems first', () => assert.deepEqual(names({ sort: 'health' })[0], 'api'));
  it('needs all words of a search, wherever they are', () => {
    assert.deepEqual(names({ search: 'WEB guest' }), ['guestbook']);
    assert.deepEqual(names({ search: 'web core' }), []);
  });
  it('joins the values of a filter with or, and filters with and', () => {
    assert.deepEqual(names({ wanted: { health: ['Healthy', 'Degraded'], sync: ['OutOfSync'] } }), [
      'api',
      'worker',
    ]);
    assert.deepEqual(names({ wanted: { autoSync: ['Enabled'] } }), ['worker']);
    assert.deepEqual(names({ wanted: { namespace: ['j*'] } }), ['worker']);
    assert.deepEqual(names({ wanted: { cluster: ['in-cluster (https://kubernetes.default.svc)'] } }), [
      'api',
      'guestbook',
    ]);
  });
  it('compares labels as Kubernetes does', () => {
    assert.deepEqual(names({ wanted: { label: ['team in (web, core)', 'tier!=front'] } }), ['api']);
    assert.deepEqual(names({ wanted: { label: ['!team'] } }), ['worker']);
  });
  it('shows favorites only', () =>
    assert.deepEqual(names({ onlyFavorites: true }, new Set(['argocd/api'])), ['api']));
  it('counts what another choice of the same filter would show', () => {
    const { counts } = select(APPLICATIONS, { ...EMPTY_QUERY, wanted: { health: ['Degraded'] } });
    assert.deepEqual(Object.fromEntries(counts.health), { Degraded: 1, Healthy: 2 });
    assert.deepEqual(Object.fromEntries(counts.sync), { OutOfSync: 1 });
  });
  it('is fast with 5,000 applications', () => {
    const many = manyApplications(5000);
    select(many, EMPTY_QUERY);
    const start = performance.now();
    for (let i = 0; i < 10; i++)
      select(many, { ...EMPTY_QUERY, search: `app-${i}`, wanted: { health: ['Healthy'] } });
    // A key stroke has to be answered within a frame or two, even on a machine that is ten times slower.
    assert.ok(performance.now() - start < 1000);
  });
});

describe('the query in the address', () => {
  it('survives a round trip', () => {
    const query: ApplicationQuery = {
      search: 'front end',
      onlyFavorites: true,
      wanted: { health: ['Degraded', 'Missing'], label: ['team in (a, b)', 'x=100%'], cluster: ['east'] },
      sort: 'synced',
      isDescending: true,
    };
    const written = writeQuery(query, new URLSearchParams('view=tiles'));
    assert.equal(written.get('view'), 'tiles');
    assert.deepEqual(parseQuery(new URLSearchParams(written.toString())), query);
  });
  it('understands the addresses of the original', () => {
    const query = parseQuery(
      new URLSearchParams('proj=default&sync=OutOfSync,Unknown&health=Healthy&showFavorites=true'),
    );
    assert.deepEqual(query.wanted, {
      project: ['default'],
      sync: ['OutOfSync', 'Unknown'],
      health: ['Healthy'],
    });
    assert.equal(countFilters(query), 4);
  });
  it('is empty when nothing is chosen', () => {
    assert.equal(writeQuery(EMPTY_QUERY, new URLSearchParams('search=x&proj=y')).toString(), '');
    assert.deepEqual(withFacet({ ...EMPTY_QUERY, wanted: { sync: ['Synced'] } }, 'sync', []).wanted, {});
  });
});

describe('labels and patterns', () => {
  const labels = { team: 'web', empty: '' };
  const cases: [string, boolean][] = [
    ['team', true],
    ['!team', false],
    ['team=web', true],
    ['team==web', true],
    ['team!=web', false],
    ['other!=web', true],
    ['team in (core, web)', true],
    ['team notin (core)', true],
    ['other notin (core)', true],
    ['constructor', false],
    ['empty=', true],
  ];
  for (const [text, expected] of cases)
    it(`tests ${text}`, () => assert.equal(parseRequirement(text)(labels), expected));

  it('matches stars, without expressions that take forever', () => {
    assert.ok(matchesPattern('team-a', 'team-*'));
    assert.ok(matchesPattern('a.b', '*.*'));
    assert.ok(!matchesPattern('axb', 'a.b'));
    assert.ok(!matchesPattern('a'.repeat(2000), `${'*a'.repeat(200)}b`));
  });
});

describe('what an application says', () => {
  it('names the operation', () => {
    assert.equal(operationOf(application('a', { operation: { sync: {} } })), 'Syncing');
    const metadata = { deletionTimestamp: '2026-01-01T00:00:00Z' };
    assert.equal(operationOf(application('a', { metadata })), 'Deleting');
  });
  it('lists the sources, one or many', () => {
    const [guestbook = application('none')] = APPLICATIONS;
    assert.equal(sourcesOf(guestbook.spec).length, 1);
    const sources = [{ repoURL: 'https://a.example.com' }, { repoURL: 'https://b.example.com' }];
    assert.equal(sourcesOf({ ...guestbook.spec, sources }).length, 2);
  });
  it('describes the revision', () => {
    const revision = '47e2a1b3c4d5e6f708192a3b4c5d6e7f80910213';
    const synced = application('a', { status: { sync: { status: 'Synced', revision } } });
    assert.equal(describeRevision(synced), 'main (47e2a1b)');
    assert.equal(describeRevision(synced, true), 'main');
    assert.deepEqual(comparedRevisions(synced), [revision]);
  });
  it('respects automated sync that is turned off', () => {
    const { spec } = application('a');
    assert.ok(isAutoSynced({ ...spec, syncPolicy: { automated: {} } }));
    assert.ok(!isAutoSynced({ ...spec, syncPolicy: { automated: { enabled: false } } }));
  });
  it('reads the health of a set from its conditions', () => {
    const template = { metadata: {}, spec: application('a').spec };
    const set = { metadata: { name: 'regions' }, spec: { generators: [], template } };
    assert.equal(setHealthOf(set), 'Unknown');
    const condition = { type: 'ErrorOccurred', status: 'True', message: '', reason: '' } as const;
    assert.equal(setHealthOf({ ...set, status: { conditions: [condition] } }), 'Degraded');
  });
});

describe('changes of a watch', () => {
  it('adds, replaces and removes', () => {
    const [guestbook = application('none'), api = application('none')] = APPLICATIONS;
    const items = byKey([guestbook]);
    const changed = { ...guestbook, spec: { ...guestbook.spec, project: 'other' } };
    const result = applyChanges(items, [
      { type: 'ADDED', object: api },
      { type: 'MODIFIED', object: changed },
      { type: 'DELETED', object: api },
    ]);
    assert.deepEqual([...result.keys()], ['argocd/guestbook']);
    assert.equal(result.get('argocd/guestbook')?.spec.project, 'other');
    assert.notEqual(result, items);
  });
});
