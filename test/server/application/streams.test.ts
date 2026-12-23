/** Watches and logs: the same messages as from the original. */
import { test } from 'node:test';
import type { FakeAnswer, RecordedRequest } from '../../cluster/support/fake-api-server.ts';
import {
  accounts,
  application,
  finishOperations,
  guestbookObjects,
  passwords,
  prepareGuestbook,
  project,
} from './objects.ts';
import { asEverybody, type Step } from './programs.ts';
import { type ApplicationScene, type ApplicationStep, compareApplications } from './scene.ts';

/** The answer of the kubelet: two containers that speak in turn, a line without time, and one that does not run yet. */
function logOf({ path, query }: RecordedRequest): FakeAnswer | undefined {
  const [, pod] = /^\/api\/v1\/namespaces\/guestbook\/pods\/(.+)\/log$/.exec(path) ?? [];
  if (pod === undefined) return undefined;
  if (query.get('container') === 'waiting')
    return {
      status: 400,
      body: {
        kind: 'Status',
        apiVersion: 'v1',
        status: 'Failure',
        message: `container "waiting" in pod "${pod}" is waiting to start: ContainerCreating`,
        reason: 'BadRequest',
        code: 400,
      },
    };
  const isFirst = pod.endsWith('a');
  const lines = Array.from({ length: 5 }, (_, index) => {
    const second = String(index * 2 + (isFirst ? 0 : 1)).padStart(2, '0');
    return `2024-01-01T00:00:${second}.${isFirst ? '5' : '123456789'}Z ${index % 2 ? 'Error' : 'info'} ${pod} ${index}`;
  });
  const options = [...query].map(([name, value]) => `${name}=${value}`).sort();
  return {
    status: 200,
    body: `${[`2024-01-01T00:00:00Z ${options.join(' ')}`, ...lines, ...(isFirst ? ['no time'] : [])].join('\n')}\n`,
  };
}

const status = { sync: { status: 'Synced', comparedTo: { source: { repoURL: 'x' }, destination: {} } } };
const world: Omit<ApplicationScene, 'steps'> = {
  config: accounts,
  secret: passwords,
  rbac: {
    'policy.csv': `p, alice, applications, get, default/guestbook, allow
p, alice, logs, get, default/guestbook, allow
p, bob, applications, get, */*, allow`,
  },
  places: { '<repo>': 'http://127.0.0.1:1/repo.git' },
  objects: [
    project('web'),
    application('guestbook', { status }),
    application('other', { metadata: { labels: { team: 'a' } }, spec: { project: 'web' } }),
    ...guestbookObjects,
  ],
  control: finishOperations,
  prepare: prepareGuestbook,
  intercept: logOf,
};

test('logs', async (t) => {
  const queries = [
    'logs',
    'logs?podName=web-1-a&container=web&namespace=guestbook',
    'pods/web-1-a/logs?container=web&namespace=guestbook&tailLines=5&sinceSeconds=60&previous=true',
    'pods/web-1-b/logs?follow=true',
    'logs?kind=ReplicaSet&group=apps&resourceName=web-1&namespace=guestbook',
    'logs?kind=Deployment&resourceName=web&filter=error',
    'logs?kind=Deployment&resourceName=web&filter=!error',
    'logs?kind=Deployment&resourceName=web&filter=Error&matchCase=true',
    'logs?kind=Deployment&resourceName=web&filter=error&matchCase=true',
    'logs?kind=Deployment&resourceName=web&untilTime=2024-01-01T00:00:03Z',
    'logs?kind=Deployment&resourceName=web&untilTime=nonsense',
    'logs?kind=Deployment&resourceName=web&sinceTime=2024-01-01T00:00:03Z&tailLines=-1',
    'logs?container=waiting',
    'logs?kind=Service',
    'logs?podName=nothing',
    'logs?project=web',
  ];
  const steps = asEverybody(
    ['admin:login', 'alice:login', 'bob:login', undefined],
    ...queries.map((query) => ({ path: `/api/v1/applications/guestbook/${query}` })),
  );
  await compareApplications(t, 'logs', { ...world, steps });
  await compareApplications(t, 'logs-limited', {
    ...world,
    config: { ...accounts, 'server.maxPodLogsToRender': '1' },
    steps: [
      { as: 'admin:login', path: '/api/v1/applications/guestbook/logs' },
      { as: 'admin:login', path: '/api/v1/applications/guestbook/pods/web-1-b/logs' },
    ],
  });
});

test('watches', async (t) => {
  const admin = (step: Step): Step => ({ ...step, as: 'admin:login' });
  const during: Step[] = [
    admin({
      method: 'PATCH',
      path: '/api/v1/applications/guestbook',
      body: { patchType: 'merge', patch: '{"metadata":{"labels":{"a":"b"}}}' },
    }),
    admin({
      method: 'PATCH',
      path: '/api/v1/applications/other',
      body: { patchType: 'merge', patch: '{"metadata":{"labels":{"team":"b"}}}' },
    }),
    admin({ method: 'POST', path: '/api/v1/applications?validate=false', body: application('new') }),
    admin({ method: 'DELETE', path: '/api/v1/applications/new?cascade=false' }),
  ];
  const queries = [
    '',
    '?name=guestbook',
    '?projects=web',
    '?selector=team%3Da',
    '?name=new',
    '?resourceVersion=0',
    '?selector=%2C',
    '?resourceVersion=x',
  ];
  const steps: ApplicationStep[] = queries.flatMap((query) =>
    ['admin:login', 'alice:login', 'bob:login'].map((as) => ({
      as,
      path: `/api/v1/stream/applications${query}`,
      during,
    })),
  );
  await compareApplications(t, 'watch', { ...world, steps: steps.filter((_, index) => index % 2 === 0) });
});
