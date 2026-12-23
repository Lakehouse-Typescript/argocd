import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { liveAnswers } from './support/live-world.ts';
import { type Answers, Failure } from './support/scripted-server.ts';
import { guestbook, helmApp, projects } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};

const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook-ui
spec:
  replicas: 5
  template:
    spec:
      containers:
      - name: web
        image: example.com/guestbook:v2
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-ui
spec:
  type: ClusterIP
  ports: [{port: 80}, {port: 443}]
`;
const OTHERS = `apiVersion: v1
kind: Secret
metadata: {name: local}
data: {password: eA==}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: old-settings}
data: {a.b: z, big: '1'}
---
apiVersion: batch/v1
kind: Job
metadata: {name: hook, annotations: {argocd.argoproj.io/hook: PreSync}}
`;
const files = {
  'apps/guestbook/deployment.yaml': DEPLOYMENT,
  'apps/guestbook/others.yaml': OTHERS,
  'apps/guestbook/notes.txt': 'not a manifest',
  'apps/empty/notes.txt': 'nothing',
  'apps/broken/a.yaml': 'kind: [',
};

/** An annotation that lets the server compare. */
const serverSide = {
  ...guestbook,
  metadata: {
    ...guestbook.metadata,
    annotations: { 'argocd.argoproj.io/compare-options': 'ServerSideDiff=true' },
  },
};
const diffAnswers: Answers = {
  ...liveAnswers,
  'ApplicationService/Get': (request, ...more) => {
    if (request['name'] === 'server-side') return serverSide;
    const get = liveAnswers['ApplicationService/Get'];
    return typeof get === 'function' ? get(request, ...more) : {};
  },
  'ProjectService/GetDetailedProject': { project: projects[0] },
  'ApplicationService/ServerSideDiff': ({ liveResources, targetManifests }) => ({
    items: Object.values(Object(liveResources)).map((live, index) => ({
      ...Object(live),
      liveState: Object(live)['liveState'] ?? 'null',
      targetState: Object(targetManifests)[index] || 'null',
      modified: Object(live)['kind'] !== 'Service',
    })),
    modified: true,
  }),
  'ApplicationService/GetManifestsWithFiles': {
    manifests: [
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name: 'guestbook-ui', namespace: 'guestbook' },
      }),
    ],
  },
  'ApplicationService/Sync': {},
};

/** The project is only needed for local files. The others have a checksum with times or a random order. */
const otherCalls = [
  'ProjectService/GetDetailedProject',
  'ApplicationService/GetManifestsWithFiles',
  'ApplicationService/ServerSideDiff',
];

const add = (args: readonly string[], more: Partial<Case> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = {
    args,
    files,
    answers: diffAnswers,
    otherCalls,
    isAnyOrder: true,
    ...more,
  };
};
const line = (text: string, more?: Partial<Case>): void => add(text.split(' '), more);
const failing = (method: string): Partial<Case> => ({
  answers: { ...diffAnswers, [`ApplicationService/${method}`]: new Failure('PermissionDenied', 'no') },
});

for (const text of [
  '',
  'guestbook',
  'none',
  'guestbook shop',
  'argocd/guestbook',
  'guestbook -N argocd',
  'guestbook --refresh',
  'guestbook --hard-refresh',
  'guestbook --exit-code=false',
  'guestbook --diff-exit-code 7',
  'guestbook --revision v1',
  'guestbook --revisions v1 --source-positions 1',
  'shop --revisions v1 --source-positions 1',
  'shop --revisions v1 --source-positions 4',
  'shop --revisions v1 --source-names chart',
  'shop --revisions v1 --source-names none',
  'shop --revisions v1 --source-names chart --source-positions 1',
  'shop --revisions v1 --revisions v2 --source-positions 1',
  'guestbook --server-side-diff',
  'server-side',
  'server-side --server-side-diff=false',
  'server-side --server-side-diff-concurrency 0',
  'server-side --server-side-diff-concurrency 1 --server-side-diff-max-batch-kb 1',
  'server-side --local apps/guestbook',
  'guestbook --local apps/guestbook --server-side-generate',
  'guestbook --local apps/empty --server-side-generate',
  'guestbook --local apps/none --server-side-generate',
  'guestbook --local apps --server-side-generate --local-include *.txt',
  'server-side --local apps/guestbook --server-side-generate',
])
  line(`app diff ${text}`.trim());
for (const directory of ['guestbook', 'empty', 'broken', 'none']) {
  line(`app diff guestbook --local {home}/apps/${directory} --local-repo-root {home}`);
  line(`app manifests guestbook --local {home}/apps/${directory} --local-repo-root {home}`);
  line(`app sync guestbook --async --local {home}/apps/${directory} --local-repo-root {home}`);
}
line('app diff guestbook --local {home}/apps/guestbook --local-repo-root {home}/apps/empty');
line('app diff guestbook --local apps/guestbook');
for (const method of ['ManagedResources', 'ServerSideDiff', 'GetManifests'])
  line('app diff server-side', failing(method));
line('app diff server-side --revision v1', failing('GetManifests'));

for (const [name, value] of Object.entries({
  'KUBECTL_EXTERNAL_DIFF ': 'diff -b',
  'missing program': 'no-such-diff',
  quotes: "diff 'x",
  'more words': 'diff --brief -N',
  failing: 'false',
  silent: 'true',
}))
  cases[`external diff: ${name}`] = {
    args: ['app', 'diff', 'guestbook'],
    answers: diffAnswers,
    env: { KUBECTL_EXTERNAL_DIFF: value },
    otherCalls,
    editLog: (text) => text.replace(/^.*cannot show the difference: .*\n/gm, ''),
    edit: (text) => text.replace(/\/tmp\/\S+?\//g, ''),
  };

const settings = (more: object, app: object = guestbook): Partial<Case> => ({
  answers: {
    ...diffAnswers,
    'ApplicationService/Get': app,
    'SettingsService/Get': { appLabelKey: 'app.kubernetes.io/instance', ...more },
  },
});
line('app diff guestbook', settings({ trackingMethod: 'annotation' }));
line('app diff guestbook', settings({ trackingMethod: 'label', installationID: 'x' }));
line(
  'app diff guestbook',
  settings({
    resourceOverrides: { 'apps/Deployment': { ignoreDifferences: 'jsonPointers: [/spec/replicas]\n' } },
  }),
);
for (const ignored of [
  { jsonPointers: ['/spec/replicas'] },
  { jqPathExpressions: ['.spec.template.spec.containers[].image'] },
  { jqPathExpressions: ['.['] },
  { managedFieldsManagers: ['argocd-controller'] },
])
  line(
    'app diff guestbook',
    settings(
      {},
      {
        ...guestbook,
        spec: { ...guestbook.spec, ignoreDifferences: [{ group: 'apps', kind: 'Deployment', ...ignored }] },
      },
    ),
  );

for (const text of [
  'guestbook --preview-changes',
  'guestbook --preview-changes --assumeYes',
  'guestbook --preview-changes --assumeYes --revision v1',
  'shop --preview-changes --assumeYes --revisions v1 --source-positions 1',
  'server-side --preview-changes --assumeYes',
  'guestbook --preview-changes --assumeYes --local {home}/apps/guestbook --local-repo-root {home}',
])
  line(`app sync --async ${text}`);
for (const input of ['y\n', 'n\n', '']) line('app sync --async guestbook --preview-changes', { input });
line('app sync --async guestbook --preview-changes', {
  answers: { ...diffAnswers, 'ApplicationService/ManagedResources': { items: [] } },
});
line('app sync --async metrics --local {home}/apps/guestbook --dry-run', {
  answers: {
    ...diffAnswers,
    'ApplicationService/Get': {
      ...helmApp,
      spec: { ...guestbook.spec, syncPolicy: helmApp.spec.syncPolicy },
    },
  },
});

const DIFF: Pool = {
  'exit-code': [true, 'false'],
  'diff-exit-code': ['3', '0'],
  revision: ['v1', ''],
  'hard-refresh': [true],
  refresh: [true, 'false'],
  'server-side-diff': [true, 'false'],
  'server-side-diff-concurrency': ['2', '-1', '-5'],
  'server-side-diff-max-batch-kb': ['1', '0'],
  'source-positions': ['1', '2,1'],
  'app-namespace': ['argocd'],
};
for (let i = 0; i < 30; i++)
  add(['app', 'diff', random.pick(['guestbook', 'server-side', 'shop']), ...randomFlags(random, DIFF, 4)]);

compareWithOriginal('app-diff', cases);
