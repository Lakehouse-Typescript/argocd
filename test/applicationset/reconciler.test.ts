/** Compares several looks at an ApplicationSet with the original: Applications, status, events and errors. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import { appSet, cluster, compareScenarios, live, project, reconcile, template } from './scenarios.ts';
import type { Step, WorldInput } from './world.ts';

const list = (...elements: (string | object)[]): object => ({
  list: { elements: elements.map((element) => (typeof element === 'string' ? { name: element } : element)) },
});

/** An ApplicationSet with one Application for each name. */
const named = (names: string[], spec: object = {}, metadata: object = {}): KubernetesObject =>
  appSet({ generators: [list(...names)], template: template('{{name}}'), ...spec }, metadata);

const RESOURCES = 'resources-finalizer.argocd.argoproj.io';
const SOURCE = { repoURL: 'https://git.example.com/apps.git', path: 'guestbook' };
const FAILED = { type: 'ErrorOccurred', status: 'True', reason: 'ErrorOccurred', message: 'old problem' };

/** One look at an ApplicationSet with one Application `a` that exists already. */
const update = (
  existing: Parameters<typeof live>[1],
  set: { spec?: object; template?: object; world?: Omit<Partial<WorldInput>, 'steps' | 'objects'> } = {},
): WorldInput =>
  reconcile(
    [named(['a'], { ...(set.template && { template: set.template }), ...set.spec }), live('a', existing)],
    ['reconcile', 'reconcile'],
    set.world,
  );

const ignore = (rules: object[], generated: object, existing: object): WorldInput =>
  update(
    { spec: existing },
    { template: template('{{name}}', generated), spec: { ignoreApplicationDifferences: rules } },
  );

const REMOVE: Step = { op: 'delete', kind: 'ApplicationSet', name: 'argocd/guestbook' };

compareScenarios('reconciler', {
  'creates, updates and deletes Applications': reconcile(
    [named(['a', 'b'])],
    [
      'reconcile',
      'reconcile',
      {
        op: 'apply',
        object: named(['b', 'c'], {
          template: template('{{name}}', { destination: { name: 'in-cluster' } }),
        }),
      },
      'reconcile',
      'reconcile',
    ],
  ),
  'does not touch an ApplicationSet that is gone': reconcile([], ['reconcile']),

  // Fields that stay
  'takes over an Application without an owner': update({ metadata: { ownerReferences: null } }),
  'keeps other owners': update({
    metadata: { ownerReferences: [{ apiVersion: 'v1', kind: 'ConfigMap', name: 'x', uid: '1' }] },
  }),
  'updates its own owner reference': update({
    metadata: {
      ownerReferences: [
        {
          apiVersion: 'argoproj.io/v1beta9',
          kind: 'ApplicationSet',
          name: 'guestbook',
          uid: '',
          controller: true,
        },
      ],
    },
  }),
  'does not steal an Application': reconcile(
    [
      named(['a', 'b', 'c']),
      live('b', {
        metadata: {
          ownerReferences: [
            {
              apiVersion: 'argoproj.io/v1alpha1',
              kind: 'ApplicationSet',
              name: 'other',
              uid: '',
              controller: true,
            },
          ],
        },
      }),
      live('c', {
        metadata: {
          ownerReferences: [
            { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', uid: '', controller: true },
          ],
        },
      }),
    ],
    ['reconcile', 'reconcile'],
  ),
  'changes the project': update({ spec: { project: 'other' } }),
  'adds labels and annotations': update(
    {},
    { template: template('{{name}}', {}, { labels: { l: '1' }, annotations: { a: '1' } }) },
  ),
  'removes labels and annotations but no other fields': update({
    metadata: { labels: { l: '1' }, annotations: { a: '1' } },
    status: { sync: { status: 'Synced', revision: 'abc' }, health: { status: 'Healthy' } },
    operation: { sync: { revision: 'abc' } },
  }),
  'keeps the annotations of Argo CD': update({
    metadata: {
      annotations: {
        'notified.notifications.argoproj.io': '{"b620d4600c771a6f4cxxxxxxx:on-deployed": 1}',
        'argocd.argoproj.io/refresh': 'normal',
        'argocd.argoproj.io/hydrate': 'normal',
        other: 'x',
      },
    },
  }),
  'keeps annotations and labels that the ApplicationSet names': update(
    {
      metadata: {
        annotations: { kept: '1', also: '2', gone: '3', generated: 'live' },
        labels: { kept: '1', also: '2', gone: '3' },
      },
    },
    {
      template: template('{{name}}', {}, { annotations: { generated: 'new' }, labels: { new: '1' } }),
      spec: { preservedFields: { annotations: ['kept', 'generated', 'missing'], labels: ['kept'] } },
      world: { options: { preservedAnnotations: ['also'], preservedLabels: ['also'] } },
    },
  ),
  'keeps the finalizers of hooks': update({
    metadata: {
      finalizers: [
        'other.example.com/x',
        'post-delete-finalizer.argocd.argoproj.io/cleanup',
        'pre-delete-finalizer.argocd.argoproj.io',
        'post-delete-finalizer.argocd.argoproj.io',
      ],
    },
  }),
  'preserves resources on deletion': update(
    {},
    { spec: { syncPolicy: { preserveResourcesOnDeletion: true } } },
  ),
  'does not write unimportant differences': update({
    metadata: { finalizers: [RESOURCES] },
    spec: {
      source: { ...SOURCE, targetRevision: 'HEAD', directory: {}, helm: {}, kustomize: { images: [] } },
      syncPolicy: { syncOptions: [] },
      revisionHistoryLimit: null,
      info: [],
    },
  }),
  'writes a generated spec without empty options': update(
    {},
    {
      template: template('{{name}}', {
        project: '',
        syncPolicy: {},
        source: { ...SOURCE, directory: {}, helm: { parameters: [] }, plugin: {} },
      }),
    },
  ),
  'changes a source to several': update(
    {},
    {
      template: template('{{name}}', { source: null, sources: [SOURCE, { ...SOURCE, path: 'other' }] }),
    },
  ),
  'changes the destination from a server to a name': update(
    {},
    { template: template('{{name}}', { destination: { name: 'in-cluster', namespace: 'x' } }) },
  ),

  // Ignored differences
  'ignores a revision by pointer': ignore(
    [{ jsonPointers: ['/spec/source/targetRevision'] }],
    { source: { ...SOURCE, targetRevision: 'main' } },
    { source: { ...SOURCE, targetRevision: 'fix' } },
  ),
  'ignores a revision while another field changes': ignore(
    [{ jqPathExpressions: ['.spec.source.targetRevision'] }],
    { source: { ...SOURCE, targetRevision: 'main', helm: { values: 'a: 1' } } },
    { source: { ...SOURCE, targetRevision: 'fix', helm: { values: 'a: 2' } } },
  ),
  'ignores differences of Applications with a name': reconcile(
    [
      named(['a', 'b'], {
        ignoreApplicationDifferences: [{ name: 'a', jsonPointers: ['/spec/source/targetRevision'] }],
      }),
      live('a', { spec: { source: { ...SOURCE, targetRevision: 'fix' } } }),
      live('b', { spec: { source: { ...SOURCE, targetRevision: 'fix' } } }),
    ],
    ['reconcile'],
  ),
  'ignores a Helm parameter': ignore(
    [{ jqPathExpressions: ['.spec.source.helm.parameters[] | select(.name == "image.tag")'] }],
    { source: { ...SOURCE, helm: { parameters: [{ name: 'image.tag', value: '1' }] } } },
    {
      source: {
        ...SOURCE,
        helm: {
          parameters: [
            { name: 'image.tag', value: '2' },
            { name: 'another', value: 'x' },
          ],
        },
      },
    },
  ),
  'ignores automated syncs that only the cluster has': ignore(
    [{ jqPathExpressions: ['.spec.syncPolicy.automated'] }],
    {},
    { syncPolicy: { automated: { selfHeal: true } } },
  ),
  'ignores automated syncs that only the ApplicationSet has': ignore(
    [{ jqPathExpressions: ['.spec.syncPolicy.automated'] }],
    { syncPolicy: { automated: { selfHeal: true }, retry: { limit: 3 } } },
    {},
  ),
  'ignores parameters of one of several sources': ignore(
    [{ jqPathExpressions: ['.spec.sources[] | select(.repoURL | contains("test-repo")).helm.parameters'] }],
    {
      source: null,
      sources: [{ repoURL: 'https://git.example.com/test-repo', helm: { values: 'foo: bar' } }, SOURCE],
    },
    {
      source: null,
      sources: [
        {
          repoURL: 'https://git.example.com/test-repo',
          helm: { values: 'foo: bar', parameters: [{ name: 'hi', value: 'there' }] },
        },
        SOURCE,
      ],
    },
  ),
  'loses an ignored difference in a list that changes': ignore(
    [{ jqPathExpressions: ['.spec.sources[] | select(.repoURL | contains("test-repo")).helm.parameters'] }],
    {
      source: null,
      sources: [{ repoURL: 'https://git.example.com/test-repo', helm: { values: 'new: 1' } }],
    },
    {
      source: null,
      sources: [
        {
          repoURL: 'https://git.example.com/test-repo',
          helm: { values: 'foo: bar', parameters: [{ name: 'hi', value: 'there' }] },
        },
      ],
    },
  ),
  'ignores Kustomize images': ignore(
    [{ jsonPointers: ['/spec/source/kustomize/images'] }],
    { source: SOURCE },
    { source: { ...SOURCE, kustomize: { images: ['nginx:1'] } } },
  ),
  'ignores a whole plugin': ignore(
    [{ jsonPointers: ['/spec/source/plugin'] }],
    { source: { ...SOURCE, plugin: { name: 'x', env: [{ name: 'a', value: 'b' }] } } },
    { source: { ...SOURCE, plugin: { name: 'y' } } },
  ),
  'ignores an annotation': update(
    { metadata: { annotations: { 'foo.bar': 'baz', other: 'x' } } },
    {
      spec: {
        ignoreApplicationDifferences: [
          { jqPathExpressions: ['.metadata.annotations | select(.["foo.bar"] == "baz")'] },
        ],
      },
    },
  ),
  'ignores the name': update(
    {},
    { spec: { ignoreApplicationDifferences: [{ jsonPointers: ['/metadata/name', '/operation'] }] } },
  ),
  'fails with an invalid jq expression': ignore([{ jqPathExpressions: ['.spec['] }], {}, {}),
  'survives a pointer that does not exist': ignore([{ jsonPointers: ['/spec/none/there', 'x'] }], {}, {}),
  'fails when the whole spec is ignored': ignore(
    [{ jqPathExpressions: ['.kind'] }],
    { source: { ...SOURCE, path: 'other' } },
    {},
  ),

  // Policies
  ...Object.fromEntries(
    ['sync', 'create-only', 'create-update', 'create-delete'].flatMap((policy) =>
      [undefined, 'create-only', 'create-delete', 'sync'].flatMap((own) =>
        [true, false].map((enablePolicyOverride) => [
          `follows the policy ${policy} with ${own ?? 'none'} in the ApplicationSet, override ${enablePolicyOverride}`,
          reconcile(
            [
              named(['a', 'c'], own ? { syncPolicy: { applicationsSync: own } } : {}),
              live('a', { spec: { project: 'other' } }),
              live('b'),
            ],
            ['reconcile'],
            { options: { policy, enablePolicyOverride } },
          ),
        ]),
      ),
    ),
  ),
  ...Object.fromEntries(
    ['sync', 'create-only', 'create-update', 'create-delete'].map((policy) => [
      `deletes an ApplicationSet with the policy ${policy}`,
      reconcile(
        [
          named(['a'], {}, { finalizers: [RESOURCES] }),
          live('a', { metadata: { finalizers: [RESOURCES] } }),
          live('b'),
        ],
        [REMOVE, 'reconcile', 'reconcile'],
        { options: { policy } },
      ),
    ]),
  ),
  'keeps other finalizers of a deleted ApplicationSet': reconcile(
    [named(['a'], {}, { finalizers: ['x.example.com/y', RESOURCES] })],
    [REMOVE, 'reconcile', 'reconcile'],
  ),

  // Deletion
  'removes the finalizer when the cluster is gone': reconcile(
    [
      named([]),
      cluster('Prod', 'https://prod.example.com'),
      live('empty', { metadata: { finalizers: [RESOURCES] }, spec: { destination: {} } }),
      live('server', {
        metadata: { finalizers: [RESOURCES, 'x.example.com/y'] },
        spec: { destination: { server: 'https://gone.example.com' } },
      }),
      live('name', { metadata: { finalizers: [RESOURCES] }, spec: { destination: { name: 'gone' } } }),
      live('both', {
        metadata: { finalizers: [RESOURCES] },
        spec: { destination: { name: 'Prod', server: 'https://prod.example.com' } },
      }),
      live('foreground', {
        metadata: { finalizers: [`${RESOURCES}/foreground`] },
        spec: { destination: { name: 'gone' } },
      }),
      live('valid', {
        metadata: { finalizers: [RESOURCES] },
        spec: { destination: { server: 'https://prod.example.com' } },
      }),
      live('validname', { metadata: { finalizers: [RESOURCES] }, spec: { destination: { name: 'Prod' } } }),
      live('incluster', {
        metadata: { finalizers: [RESOURCES] },
        spec: { destination: { name: 'in-cluster' } },
      }),
      live('none', { spec: { destination: { name: 'gone' } } }),
    ],
    ['reconcile', 'reconcile'],
  ),

  // Errors
  'reports a generator that fails, and that it works again': reconcile(
    [appSet({ generators: [{ list: { elementsYaml: '{' } }], template: template('{{name}}') }), live('a')],
    ['reconcile', { op: 'apply', object: named(['a']) }, 'reconcile'],
  ),
  'reports a template that fails': reconcile(
    [
      appSet({
        goTemplate: true,
        goTemplateOptions: ['missingkey=error'],
        generators: [list('a')],
        template: template('{{.nope}}'),
      }),
    ],
    ['reconcile', 'reconcile'],
  ),
  'reports problems of Applications': reconcile(
    [
      appSet({
        generators: [
          list(
            { name: 'a', project: 'default', cluster: 'in-cluster' },
            { name: 'b', project: 'missing', cluster: 'in-cluster' },
            { name: 'c', project: 'default', cluster: 'nowhere' },
            { name: 'a', project: 'other', cluster: 'in-cluster' },
            { name: '', project: 'default', cluster: 'in-cluster' },
            { name: 'd', project: 'default', cluster: 'in-cluster' },
          ),
        ],
        template: template('{{name}}', { project: '{{project}}', destination: { name: '{{cluster}}' } }),
      }),
      live('b'),
      live('old'),
    ],
    [
      'reconcile',
      { op: 'apply', object: project('missing') },
      'reconcile',
      { op: 'apply', object: named(['b']) },
      'reconcile',
    ],
  ),
  'reports one problem': reconcile(
    [named(['a', 'b'], { template: template('{{name}}', { project: 'missing' }) }), live('a')],
    ['reconcile'],
  ),
  'has nothing to generate': reconcile([named([])], ['reconcile']),
  'replaces the conditions of an earlier look': reconcile(
    [
      {
        ...named(['a']),
        status: {
          conditions: [
            { ...FAILED, lastTransitionTime: '@now-3600' },
            {
              type: 'ResourcesUpToDate',
              status: 'False',
              reason: 'x',
              message: 'y',
              lastTransitionTime: '@now-3600',
            },
            {
              type: 'RolloutProgressing',
              status: 'True',
              reason: 'x',
              message: 'y',
              lastTransitionTime: '@now-3600',
            },
            {
              type: 'ParametersGenerated',
              status: 'True',
              reason: 'ParametersGenerated',
              message: 'All parameters have been generated successfully',
              lastTransitionTime: '@now-3600',
            },
          ],
          applicationStatus: [
            {
              application: 'a',
              status: 'Waiting',
              message: '',
              step: '1',
              targetRevisions: [],
              lastTransitionTime: '@now-60',
            },
          ],
          resources: [{ name: 'gone', namespace: 'argocd', status: 'Synced' }],
        },
      },
    ],
    ['reconcile', { op: 'age', name: 'argocd/guestbook', seconds: 600 }, 'reconcile'],
  ),
  'limits the resources in the status': reconcile(
    [named(['c', 'a', 'd', 'b'])],
    ['reconcile', { op: 'apply', object: named(['d', 'b']) }, 'reconcile'],
    { options: { maxResourcesStatus: 2 } },
  ),
  'shows the state of the Applications': reconcile(
    [named(['a', 'b'])],
    [
      'reconcile',
      {
        op: 'patch',
        kind: 'Application',
        name: 'argocd/b',
        object: { status: { sync: { status: 'OutOfSync' }, health: { status: 'Degraded', message: 'x' } } },
      },
      'reconcile',
    ],
  ),
  'removes the refresh annotation': reconcile(
    [named(['a'], {}, { annotations: { 'argocd.argoproj.io/application-set-refresh': 'true' } })],
    ['reconcile', 'reconcile'],
  ),
  'removes only the refresh annotation': reconcile(
    [named(['a'], {}, { annotations: { 'argocd.argoproj.io/application-set-refresh': 'true', x: 'y' } })],
    ['reconcile'],
  ),
  'changes nothing in dry-run mode': reconcile(
    [named(['a', 'c']), live('a', { spec: { project: 'other' } }), live('b')],
    ['reconcile', 'reconcile'],
    { options: { dryRun: true } },
  ),
  'works in another namespace': reconcile(
    [
      named(['a'], {}, { namespace: 'team' }),
      live('old', { metadata: { namespace: 'team' } }),
      live('old'),
      live('other', { metadata: { namespace: 'other' } }),
    ],
    [{ op: 'reconcile', name: 'team/guestbook' }],
  ),
});
