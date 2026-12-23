/** Application sets for the tests. */
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { accounts, passwords, project } from '../application/objects.ts';
import type { Step } from '../application/programs.ts';
import type { ApplicationScene } from '../application/scene.ts';

/** The users of the tests, and somebody who has not logged in. */
export const everybody = ['admin:login', 'alice:login', 'bob:login', undefined];

/** A template for applications of the guestbook. */
export const template = (name = '{{name}}', projectName = 'default'): object => ({
  metadata: { name },
  spec: {
    project: projectName,
    source: { repoURL: '<repo>', path: 'guestbook', targetRevision: 'HEAD' },
    destination: { server: '<cluster>', namespace: 'guestbook' },
  },
});
/** A generator with fixed parameters. */
export const list = (...elements: object[]): object => ({ list: { elements } });

/** An application set for two applications. */
export const applicationSet = (
  name: string,
  { metadata = {}, status, ...spec }: { metadata?: object; status?: object; [key: string]: unknown } = {},
): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'ApplicationSet',
  metadata: { name, ...metadata },
  spec: { generators: [list({ name: 'one' }, { name: 'two' })], template: template(), ...spec },
  ...(status && { status }),
});

/** An application in the status of an application set. */
export const resource = (name: string, health?: object): object => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  kind: 'Application',
  namespace: 'argocd',
  name,
  status: 'Synced',
  ...(health && { health }),
});

/** An installation with application sets in several namespaces. */
export const world: Omit<ApplicationScene, 'steps'> = {
  config: accounts,
  secret: passwords,
  rbac: {
    'policy.csv': [
      'p, alice, applicationsets, *, web/*, allow',
      'p, alice, applicationsets, get, default/tree, allow',
      'p, bob, applicationsets, create, */*, allow',
      'p, bob, applicationsets, get, other/apart/*, allow',
    ].join('\n'),
  },
  flags: ['--application-namespaces', 'apart,team-*'],
  options: { applicationNamespaces: ['apart', 'team-*'] },
  places: { '<repo>': 'http://127.0.0.1:1/repo.git' },
  objects: [
    project('default'),
    project('web'),
    project('other'),
    applicationSet('web', { template: template('{{name}}', 'web'), metadata: { labels: { team: 'a' } } }),
    applicationSet('tree', {
      metadata: { uid: '00000000-0000-4000-8000-000000000001', labels: { team: 'a', tier: 'front' } },
      status: {
        resources: [
          resource('two', { status: 'Healthy', message: 'fine' }),
          resource('one'),
          resource('three', { status: 'Degraded', lastTransitionTime: '2024-01-01T00:00:00Z' }),
        ],
      },
    }),
    applicationSet('nowhere', { template: template('{{name}}', '') }),
    applicationSet('web', { template: template('x', 'other'), metadata: { namespace: 'apart' } }),
    applicationSet('web', { metadata: { namespace: 'team-a' } }),
    applicationSet('hidden', { metadata: { namespace: 'elsewhere' } }),
    {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: { name: 'tree.1', namespace: 'argocd' },
      involvedObject: {
        kind: 'ApplicationSet',
        name: 'tree',
        namespace: 'argocd',
        uid: '00000000-0000-4000-8000-000000000001',
      },
      reason: 'Created',
      message: 'it is there',
      type: 'Normal',
    },
  ],
};

/** Creates an application set. */
export const post = (body: unknown, query = ''): Step => ({
  method: 'POST',
  path: `/api/v1/applicationsets${query}`,
  body,
});
