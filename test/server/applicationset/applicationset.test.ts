/** Reads, creates and deletes application sets: the same answers, objects and events as from the original. */
import { test } from 'node:test';
import type { ApplicationSet, ApplicationSetList } from '../../../src/api/types.ts';
import { compareStrings } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { asEverybody, type Step } from '../application/programs.ts';
import { type Answer, compareApplications } from '../application/scene.ts';
import { applicationSet, everybody, list, post, resource, template, world } from './support.ts';

test('reading', async (t) => {
  const paths = [
    '',
    '?projects=web',
    '?projects=default&projects=other',
    '?projects=unknown',
    '?selector=team%3Da',
    '?selector=team%3Da,tier!%3Dfront',
    '?selector=%3D%3D',
    '?appsetNamespace=argocd',
    '?appsetNamespace=apart',
    '?appsetNamespace=elsewhere',
    '/web',
    '/web?appsetNamespace=apart',
    '/web?appsetNamespace=team-a',
    '/web?appsetNamespace=team-b',
    '/hidden?appsetNamespace=elsewhere',
    '/unknown',
    '/nowhere',
    '/tree/resource-tree',
    '/web/resource-tree',
    '/unknown/resource-tree',
    '/hidden/resource-tree?appsetNamespace=elsewhere',
    '/tree/events',
    '/web/events',
    '/unknown/events',
  ];
  const steps = asEverybody(everybody, ...paths.map((path) => ({ path: `/api/v1/applicationsets${path}` })));
  // The original has those with the same name in random order.
  const adjust = (answer: Answer): Answer => {
    const { items } = answer.body as Partial<ApplicationSetList>;
    items?.sort(({ metadata: a }, { metadata: b }) =>
      compareStrings(`${a.name} ${a.namespace}`, `${b.name} ${b.namespace}`),
    );
    return answer;
  };
  await compareApplications(t, 'applicationsets-read', { ...world, steps }, adjust);
});

test('creating and deleting', async (t) => {
  const inWeb = (name: string, more: object = {}): KubernetesObject =>
    applicationSet(name, { template: template('{{name}}', 'web'), ...more });
  const remove = (path: string): Step => ({ method: 'DELETE', path: `/api/v1/applicationsets/${path}` });
  const steps = asEverybody(
    ['bob:login', 'alice:login', 'admin:login', undefined],
    post({}),
    post(''),
    post(inWeb('new'), '?dryRun=true'),
    post(inWeb('new')),
    post(inWeb('new')),
    post(inWeb('new', { goTemplate: true })),
    post(inWeb('new', { goTemplate: true, metadata: { labels: { a: 'b' } } }), '?upsert=true'),
    post(inWeb('new', { metadata: { annotations: { c: 'd' } } }), '?upsert=true'),
    post(applicationSet('new'), '?upsert=true'),
    post(applicationSet('new')),
    post(inWeb('templated', { template: template('x', '{{project}}') })),
    post(inWeb('templated', { template: template('x', 'web-{{ .project }}') }), '?dryRun=true'),
    post(inWeb('missing', { template: template('x', 'missing') })),
    post(inWeb('no-project', { template: template('x', '') })),
    post(inWeb('invalid', { generators: [{}] })),
    post(inWeb('invalid', { generators: [{ unknown: {} }, list()] })),
    post(inWeb('invalid', { generators: [{ list: { elements: [] }, git: {} }] })),
    post(inWeb('empty', { generators: [] })),
    post(inWeb('new', { metadata: { namespace: 'apart' } })),
    post(inWeb('new', { metadata: { namespace: 'elsewhere' } })),
    post(inWeb('new', { metadata: { finalizers: ['example.com/keep'] } }), '?upsert=true'),
    post(inWeb('strategy', { strategy: { type: 'RollingSync' }, status: { resources: [resource('x')] } })),
    post(inWeb('strategy', { status: { resources: [resource('x'), resource('one')] } }), '?dryRun=true'),
    remove('new?appsetNamespace=apart'),
    remove('hidden?appsetNamespace=elsewhere'),
    remove('unknown'),
    remove('strategy'),
    remove('new'),
    remove('web'),
  );
  // The original lists the applications of a dry run in random order.
  const adjust = (answer: Answer, { path }: Step): Answer => {
    const { status } = answer.body as { status?: ApplicationSet['status'] };
    if (path.includes('dryRun'))
      status?.resources?.sort((a, b) => compareStrings(a.name ?? '', b.name ?? ''));
    return answer;
  };
  await compareApplications(t, 'applicationsets-change', { ...world, steps }, adjust);
});
