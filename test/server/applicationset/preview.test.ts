/** What application sets would create, and how they change: the same as from the original. */
import { test } from 'node:test';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { guestbookRepository } from '../application/objects.ts';
import { asEverybody, type Step } from '../application/programs.ts';
import { type Answer, compareApplications } from '../application/scene.ts';
import { applicationSet, everybody, list, post, template, world } from './support.ts';

test('generating applications', async (t) => {
  const repository = guestbookRepository();
  repository.commit({ 'clusters/a.yaml': 'name: a\n', 'clusters/b.json': '{"name": "b"}' }, 'Add clusters');
  const git = (more: object): object => ({ git: { repoURL: '<repo>', revision: 'HEAD', ...more } });
  const directories = git({ directories: [{ path: '*' }, { path: 'broken', exclude: true }] });
  const cases: KubernetesObject[] = [
    applicationSet('list'),
    applicationSet('list', { metadata: { namespace: 'apart' } }),
    applicationSet('list', { metadata: { namespace: 'elsewhere' } }),
    applicationSet('web', { template: template('{{name}}', 'web') }),
    applicationSet('missing', { template: template('x', 'missing') }),
    applicationSet('templated', { template: template('x', '{{name}}') }),
    applicationSet('invalid', { generators: [{}] }),
    applicationSet('directories', { generators: [directories], template: template('{{path.basename}}') }),
    applicationSet('files', { generators: [git({ files: [{ path: 'clusters/*' }] })] }),
    applicationSet('nothing', { generators: [git({ files: [{ path: 'missing/*' }] })] }),
    applicationSet('no-branch', { generators: [git({ revision: 'missing', directories: [{ path: '*' }] })] }),
    applicationSet('clusters', { generators: [{ clusters: {} }] }),
    applicationSet('matrix', {
      generators: [{ matrix: { generators: [list({ name: 'a' }), directories] } }],
      template: template('{{name}}-{{path.basename}}'),
    }),
    applicationSet('go', { goTemplate: true, template: template('{{ .name | upper }}') }),
    applicationSet('go', { goTemplate: true, template: template('{{ .name | nothing }}') }),
    applicationSet('go', {
      goTemplate: true,
      goTemplateOptions: ['missingkey=error'],
      template: template('{{ .unknown }}'),
    }),
    applicationSet('patched', {
      goTemplate: true,
      templatePatch: 'metadata:\n  labels:\n    a: "{{ .name }}"',
    }),
    applicationSet('plugin', { generators: [{ plugin: { configMapRef: { name: 'missing' } } }] }),
    applicationSet('scm', {
      generators: [{ scmProvider: { github: { organization: 'x', api: 'http://127.0.0.1:1/' } } }],
    }),
  ];
  const steps = asEverybody(
    everybody,
    { method: 'POST', path: '/api/v1/applicationsets/generate', body: {} },
    ...cases.map((applicationSet) => ({
      method: 'POST',
      path: '/api/v1/applicationsets/generate',
      body: { applicationSet },
    })),
  );
  const places = { '<repo>': repository.url };
  // The log of the original has whole generators and all parameters as Go prints them.
  const shortened = (text: string): string => text.replaceAll(/ (?:generator|params)="(?:\\.|[^"\\])*"/g, '');
  const adjust = (answer: Answer): Answer => {
    const body = answer.body as { error?: string; message?: string };
    const { error, message } = body;
    if (error === undefined || message === undefined) return answer;
    return { ...answer, body: { ...body, error: shortened(error), message: shortened(message) } };
  };
  await compareApplications(t, 'applicationsets-generate', { ...world, places, steps }, adjust);
});

test('watching', async (t) => {
  const admin = (step: Step): Step => ({ ...step, as: 'admin:login' });
  const during: Step[] = [
    admin(
      post(
        applicationSet('web', { template: template('y', 'web'), metadata: { labels: { team: 'b' } } }),
        '?upsert=true',
      ),
    ),
    admin(post(applicationSet('new'))),
    admin(
      post(
        applicationSet('web', { template: template('y', 'other'), metadata: { namespace: 'apart' } }),
        '?upsert=true',
      ),
    ),
    admin({ method: 'DELETE', path: '/api/v1/applicationsets/new' }),
  ];
  const queries = [
    '',
    '?name=web',
    '?name=web&appSetNamespace=apart',
    '?projects=web&projects=other',
    '?selector=team%3Da',
    '?selector=%3D%3D',
    '?name=web&resourceVersion=1000000',
    '?resourceVersion=nonsense',
  ];
  const path = '/api/v1/stream/applicationsets';
  const steps = [
    ...queries.map((query) => ({ as: 'admin:login', path: path + query, during })),
    ...['alice:login', 'bob:login'].map((as) => ({ as, path, during })),
  ];
  await compareApplications(t, 'applicationsets-watch', { ...world, steps });
});
