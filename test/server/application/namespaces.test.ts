/** Applications in other namespaces than that of Argo CD: the same answers and changes as from the original. */
import { test } from 'node:test';
import type { StoredAppState } from '../../../src/cache/index.ts';
import {
  accounts,
  application,
  finishOperations,
  guestbookObjects,
  guestbookRepository,
  guestbookResources,
  guestbookTree,
  passwords,
  prepareGuestbook,
  project,
} from './objects.ts';
import { asEverybody } from './programs.ts';
import { type Answer, type ApplicationScene, type ApplicationStep, compareApplications } from './scene.ts';

const USERS = ['admin:login', 'alice:login', 'bob:login', 'proj:web:deployer'];

const status = {
  sync: { status: 'Synced', comparedTo: { source: { repoURL: 'x' }, destination: {} } },
  resources: [{ group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'guestbook', name: 'web' }],
};

/** The namespaces have an application with the name of one of ours. */
const prepare = async (state: StoredAppState): Promise<void> => {
  await prepareGuestbook(state);
  await state.setManagedResources('team-a_guestbook', guestbookResources);
  await state.setResourcesTree('team-a_guestbook', guestbookTree);
};

/** Objects with the label that says that the application in `team-a` manages them. */
const tracked = guestbookObjects.map((object) => ({
  ...object,
  metadata: {
    ...object.metadata,
    annotations: {
      ...object.metadata?.annotations,
      ...(object.kind === 'Deployment' && {
        'argocd.argoproj.io/tracking-id': 'team-a_guestbook:apps/Deployment:guestbook/web',
      }),
    },
  },
}));

/** The original has applications with the same name in random order. */
const sortedItems = (answer: Answer): Answer => {
  const { items } = (answer.body ?? {}) as { items?: { metadata: { name: string; namespace?: string } }[] };
  if (Array.isArray(items) && items.every(({ metadata }) => metadata?.namespace))
    items.sort(({ metadata: a }, { metadata: b }) =>
      `${a.name}/${a.namespace}` < `${b.name}/${b.namespace}` ? -1 : 1,
    );
  return answer;
};

test('applications in other namespaces', async (t) => {
  const repository = guestbookRepository();
  const deployment = 'namespace=guestbook&resourceName=web&version=v1&group=apps&kind=Deployment';
  const pod = 'namespace=guestbook&resourceName=web-1-a&version=v1&kind=Pod';
  const inTeam = 'appNamespace=team-a';
  const root = '/api/v1/applications/guestbook';
  const metadata = { namespace: 'team-a' };
  const changes: ApplicationStep[] = [
    { method: 'POST', path: `${root}/sync`, body: { appNamespace: 'team-a', prune: true } },
    { method: 'POST', path: `${root}/sync`, body: { appNamespace: 'team-a', project: 'web' } },
    { method: 'POST', path: `${root}/sync`, body: { appNamespace: 'secret' } },
    { method: 'POST', path: `${root}/rollback`, body: { appNamespace: 'team-a', id: 1 } },
    {
      method: 'POST',
      path: `${root}/resource/actions/v2`,
      body: {
        appNamespace: 'team-a',
        namespace: 'guestbook',
        resourceName: 'web',
        version: 'v1',
        group: 'apps',
        kind: 'Deployment',
        action: 'restart',
      },
    },
    { method: 'DELETE', path: `${root}/resource?${pod}&${inTeam}` },
    {
      method: 'PATCH',
      path: root,
      body: { appNamespace: 'team-a', patchType: 'merge', patch: '{"metadata":{"labels":{"a":"b"}}}' },
    },
    { method: 'PUT', path: `${root}/spec?${inTeam}`, body: application('x').spec },
    {
      method: 'PUT',
      path: root,
      body: application('guestbook', { metadata: { ...metadata, labels: { c: 'd' } } }),
    },
    { method: 'POST', path: '/api/v1/applications', body: application('new', { metadata }) },
    {
      method: 'POST',
      path: '/api/v1/applications',
      body: application('new', { metadata: { namespace: 'secret' } }),
    },
    {
      method: 'POST',
      path: '/api/v1/applications',
      body: application('new-in-web', { metadata, spec: { project: 'web' } }),
    },
    { method: 'DELETE', path: `${root}/operation?${inTeam}` },
    { method: 'DELETE', path: `/api/v1/applications/new?${inTeam}` },
    { method: 'DELETE', path: `/api/v1/applications/new-in-web?${inTeam}&project=web` },
    { method: 'DELETE', path: `${root}?appNamespace=secret` },
  ];
  const paths = [
    '/api/v1/applications?fields=items.metadata.name%2Citems.metadata.namespace',
    `/api/v1/applications?${inTeam}&fields=items.metadata.name`,
    '/api/v1/applications?appNamespace=secret&fields=items.metadata.name',
    `${root}?${inTeam}`,
    `${root}?${inTeam}&refresh=normal`,
    `${root}?appNamespace=team-b`,
    `${root}?appNamespace=secret`,
    `${root}/resource-tree?${inTeam}`,
    `${root}/managed-resources?${inTeam}`,
    `${root}/manifests?${inTeam}`,
    `${root}/syncwindows?${inTeam}`,
    `${root}/links?${inTeam}`,
    `${root}/events?${inTeam}`,
    `${root}/resource?${deployment}&${inTeam}`,
    `${root}/resource/actions?${deployment}&${inTeam}`,
    `${root}/pods/web-1-a/logs?namespace=guestbook&${inTeam}&sinceSeconds=x`,
  ];
  const scene: ApplicationScene = {
    flags: ['--application-namespaces', 'team-*'],
    options: { applicationNamespaces: ['team-*'] },
    config: accounts,
    secret: passwords,
    rbac: {
      'policy.csv': [
        // Without a namespace this is about the applications of Argo CD's own.
        'p, alice, applications, *, default/guestbook, allow',
        'p, bob, applications, *, default/team-a/*, allow',
      ].join('\n'),
    },
    objects: [
      project('default', { sourceNamespaces: ['team-a'] }),
      project('web', {
        sourceNamespaces: ['team-b'],
        roles: [
          {
            name: 'deployer',
            policies: ['p, proj:web:deployer, applications, *, web/*, allow'],
            jwtTokens: [{ iat: 1_700_000_000, id: 'id-of-proj:web:deployer' }],
          },
        ],
      }),
      application('guestbook', { status }),
      application('guestbook', {
        metadata,
        status: {
          ...status,
          history: [
            {
              id: 1,
              revision: repository.git('rev-parse', 'HEAD'),
              deployedAt: '2024-01-01T00:00:00Z',
              source: { repoURL: '<repo>', path: 'guestbook', targetRevision: 'HEAD' },
            },
          ],
        },
      }),
      application('guestbook', { metadata: { namespace: 'team-b' }, spec: { project: 'web' }, status }),
      // Its project does not allow this namespace.
      application('stranger', { metadata: { namespace: 'team-b' }, status }),
      application('guestbook', { metadata: { namespace: 'secret' }, status }),
      ...tracked,
    ],
    places: { '<repo>': repository.url },
    prepare,
    control: finishOperations,
    steps: [...asEverybody(USERS, ...paths.map((path) => ({ path }))), ...asEverybody(USERS, ...changes)],
  };
  await compareApplications(t, 'namespaces', scene, sortedItems);
});
