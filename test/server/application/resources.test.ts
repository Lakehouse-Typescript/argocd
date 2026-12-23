/** The resources of applications: the same answers and changes as from the original, whoever asks. */
import { test } from 'node:test';
import { accounts, application, guestbookObjects, passwords, prepareGuestbook, project } from './objects.ts';
import { asEverybody } from './programs.ts';
import { type ApplicationScene, type ApplicationStep, compareApplications } from './scene.ts';

const web = project('web', {
  roles: [
    {
      name: 'reader',
      policies: ['p, proj:web:reader, applications, get, web/*, allow'],
      jwtTokens: [{ iat: 1_700_000_000, id: 'id-of-proj:web:reader' }],
    },
  ],
});
const world: Omit<ApplicationScene, 'steps'> = {
  config: accounts,
  secret: passwords,
  objects: [
    web,
    application('guestbook', {
      status: { sync: { status: 'Synced', comparedTo: { source: { repoURL: 'x' }, destination: {} } } },
    }),
    ...guestbookObjects,
  ],
  prepare: prepareGuestbook,
  places: { '<repo>': 'http://127.0.0.1:1/repo.git' },
};

const root = '/api/v1/applications/guestbook';
const resource = (group: string, kind: string, name: string, more: Record<string, string> = {}): string =>
  new URLSearchParams({
    resourceName: name,
    namespace: 'guestbook',
    version: 'v1',
    group,
    kind,
    ...more,
  }).toString();

test('reading resources', async (t) => {
  const paths = [
    `${root}/resource-tree`,
    `${root}/resource-tree?project=web`,
    `${root}/managed-resources`,
    `${root}/managed-resources?kind=Secret`,
    `${root}/managed-resources?name=web&namespace=guestbook&group=apps`,
    `${root}/managed-resources?version=v2`,
    `${root}/resource?${resource('apps', 'Deployment', 'web')}`,
    `${root}/resource?${resource('', 'Secret', 'web')}`,
    `${root}/resource?${resource('', 'Pod', 'web-1-a')}`,
    `${root}/resource?${resource('', 'ConfigMap', 'someone-elses')}`,
    `${root}/resource?${resource('', 'ConfigMap', 'gone')}`,
    `${root}/resource?${resource('', 'ConfigMap', 'nothing')}`,
    `${root}/resource?${resource('apps', 'Deployment', 'web', { version: 'v7' })}`,
    `${root}/resource?${resource('apps', 'Deployment', 'web', { namespace: '' })}`,
    `${root}/resource`,
    `${root}/events`,
    `${root}/events?resourceName=web-1-a&resourceNamespace=guestbook&resourceUID=00000000-0000-4000-8000-000000000003`,
    `${root}/events?resourceName=web-1-a&resourceNamespace=guestbook`,
    `${root}/events?resourceName=nothing&resourceNamespace=guestbook&resourceUID=x`,
    `${root}/links`,
    `${root}/resource/links?${resource('apps', 'Deployment', 'web')}`,
    `${root}/resource/links?${resource('', 'Secret', 'web')}`,
    `${root}/resource/actions?${resource('apps', 'Deployment', 'web')}`,
    `${root}/resource/actions?${resource('batch', 'CronJob', 'cleanup')}`,
    `${root}/resource/actions?${resource('', 'Service', 'web')}`,
    `${root}/resource/actions?${resource('', 'ConfigMap', 'nothing')}`,
  ];
  await compareApplications(t, 'resources-read', {
    ...world,
    config: {
      ...accounts,
      'application.links': `- url: https://example.com/{{.app.metadata.name}}
  title: Dashboard
  if: app.spec.project == "default"
- url: https://example.com/{{.project.metadata.name}}/{{.cluster.name}}
  title: Project
`,
      'resource.links': `- url: https://example.com/{{.resource.kind}}/{{.resource.metadata.name}}
  title: Resource
- url: https://example.com/{{.resource.data.password}}
  title: Broken
  if: resource.kind == "Secret"
`,
      'resource.sensitive.mask.annotations': 'hidden',
    },
    rbac: {
      'policy.csv': 'p, alice, applications, get, default/guestbook, allow',
    },
    steps: asEverybody(
      ['admin:login', 'alice:login', 'bob:login', 'proj:web:reader'],
      ...paths.map((path) => ({ path })),
    ),
  });
});

test('resources have exact permissions', async (t) => {
  const policy = `p, alice, applications, get, default/*, allow
p, alice, applications, update/apps/Deployment/guestbook/web, default/guestbook, allow
p, alice, applications, delete/*/Pod/*, default/guestbook, allow
p, alice, applications, action/apps/Deployment/restart, default/guestbook, allow
p, bob, applications, get, default/*, allow
p, bob, applications, update, default/guestbook, allow
p, bob, applications, delete, default/guestbook, allow
p, bob, applications, update/*/Secret/*, default/guestbook, deny
p, bob, applications, action/*, default/guestbook, allow
p, bob, applications, action/batch/*, default/guestbook, deny`;
  const users = ['admin:login', 'alice:login', 'bob:login'];
  const patch = (
    group: string,
    kind: string,
    name: string,
    body: unknown,
    patchType = 'application/merge-patch+json',
  ) => ({
    method: 'POST',
    path: `${root}/resource?${resource(group, kind, name, { patchType })}`,
    body: JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const remove = (group: string, kind: string, name: string, more: Record<string, string> = {}) => ({
    method: 'DELETE',
    path: `${root}/resource?${resource(group, kind, name, more)}`,
  });
  const run = (group: string, kind: string, name: string, action: string) => ({
    method: 'POST',
    path: `${root}/resource/actions?${resource(group, kind, name)}`,
    body: JSON.stringify(action),
  });
  const runV2 = (group: string, kind: string, name: string, action: string, parameters: object[] = []) => ({
    method: 'POST',
    path: `${root}/resource/actions/v2`,
    body: {
      resourceName: name,
      namespace: 'guestbook',
      version: 'v1',
      group,
      kind,
      action,
      resourceActionParameters: parameters,
    },
  });
  const steps: ApplicationStep[] = [
    patch('apps', 'Deployment', 'web', { spec: { paused: true } }),
    patch('', 'Service', 'web', { metadata: { labels: { a: 'b' } } }),
    patch('', 'Secret', 'web', { data: { password: 'bmV3' } }),
    patch('', 'ConfigMap', 'nothing', {}),
    patch(
      'apps',
      'Deployment',
      'web',
      [{ op: 'replace', path: '/spec/replicas', value: 2 }],
      'application/json-patch+json',
    ),
    run('apps', 'Deployment', 'web', 'restart'),
    run('apps', 'Deployment', 'web', 'pause'),
    run('apps', 'Deployment', 'web', 'nothing'),
    runV2('apps', 'Deployment', 'web', 'scale', [{ name: 'replicas', value: '3' }]),
    runV2('batch', 'CronJob', 'cleanup', 'create-job'),
    runV2('', 'Service', 'web', 'restart'),
    remove('', 'Pod', 'web-1-a'),
    remove('', 'Service', 'web', { orphan: 'true' }),
    remove('', 'Pod', 'web-1-b', { force: 'true' }),
    remove('', 'ConfigMap', 'gone'),
    remove('', 'ConfigMap', 'nothing'),
  ];
  await compareApplications(t, 'resources-change', {
    ...world,
    rbac: { 'policy.csv': policy },
    steps: asEverybody(users, ...steps),
  });
  await compareApplications(t, 'resources-inherit', {
    ...world,
    config: { ...accounts, 'server.rbac.disableApplicationFineGrainedRBACInheritance': 'false' },
    rbac: { 'policy.csv': policy },
    steps: asEverybody(users, ...steps),
  });
});
