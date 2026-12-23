/** The repo server with Git repositories, compared with the original. */
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { TestRepository, temporaryDirectory } from '../git/support.ts';
import { compareAnswers, type ServiceCall } from './service-support.ts';
import { missingTool } from './support.ts';

const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
spec:
  replicas: 1
  selector: {matchLabels: {app: guestbook}}
  template:
    metadata: {labels: {app: guestbook}}
    spec: {containers: [{name: guestbook, image: "registry.example.com/guestbook:v1"}]}
`;
const SERVICE = `apiVersion: v1
kind: Service
metadata: {name: guestbook}
spec: {ports: [{port: 80}]}
`;
const CHART_MAP = `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-settings
data:
  greeting: {{ .Values.greeting | quote }}
  color: {{ .Values.color | quote }}
  file: {{ .Values.file | default "" | quote }}
`;

const root = temporaryDirectory();
const guestbook = new TestRepository(join(root, 'guestbook'));
const first = guestbook.commit(
  {
    'plain/deployment.yaml': DEPLOYMENT,
    'plain/service.yaml': SERVICE,
    'plain/nested/more.yaml': SERVICE.replace('name: guestbook', 'name: nested'),
    'plain/README.md': '# not a manifest\n',
    'chart/Chart.yaml': 'apiVersion: v2\nname: guestbook\nversion: 1.2.3\n',
    'chart/values.yaml': 'greeting: hello\ncolor: blue\n',
    'chart/values-production.yaml': 'color: red\n',
    'chart/templates/settings.yaml': CHART_MAP,
    'overlay/kustomization.yaml': 'namePrefix: big-\nresources: [deployment.yaml]\n',
    'overlay/deployment.yaml': DEPLOYMENT,
    'jsonnet/main.jsonnet': `function(name='guestbook') {apiVersion: 'v1', kind: 'ConfigMap', metadata: {name: name}}`,
    'broken/broken.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: [\n',
    '.hidden/file.yaml': SERVICE,
    'environments/staging/config.json': '{"cluster": "staging"}\n',
    'environments/production/config.json': '{"cluster": "production"}\n',
  },
  'First commit\n\nWith a body.',
);
guestbook.git('tag', 'v1.0.0');
guestbook.git('tag', '-a', 'v1.1.0', '-m', 'annotated');
guestbook.git('tag', 'component/2.0.0');
const second = guestbook.commit({ 'plain/service.yaml': SERVICE.replace('80', '8080') }, 'Use another port');
guestbook.git('tag', 'v1.2.0-rc.1');
guestbook.git('branch', 'stable', first);
guestbook.git('branch', 'feature/new', second);

const values = new TestRepository(join(root, 'values'));
const oldValues = values.commit({
  'production.yaml': 'greeting: good evening\ncolor: black\n',
  'note.txt': 'from another repository',
});
values.git('tag', 'old');
values.commit({ 'production.yaml': 'greeting: good night\n' });

const escaping = new TestRepository(join(root, 'escaping'));
symlinkSync('/etc/passwd', join(escaping.directory, 'link.yaml'));
escaping.commit({ 'app/service.yaml': SERVICE });

const URL = 'file://@fixtures@';
const repo = { repo: `${URL}/guestbook`, type: 'git' };
const source = (path: string, more: object = {}): object => ({ repoURL: repo.repo, path, ...more });
const manifests = (path: string, more: object = {}, sourceFields: object = {}): ServiceCall => [
  'generateManifest',
  {
    repo,
    appName: 'my-app',
    namespace: 'guestbook',
    appLabelKey: 'app.kubernetes.io/instance',
    applicationSource: source(path, sourceFields),
    ...more,
  },
];

test('revisions', async () => {
  const resolve = (ambiguousRevision: string, more: object = {}): ServiceCall => [
    'resolveRevision',
    { repo, app: { spec: { source: source('plain', more) } }, ambiguousRevision },
  ];
  const revisions = ['', 'HEAD', 'master', 'stable', 'feature/new', 'refs/heads/stable', 'v1.0.0', 'v1.1.0'];
  const ranges = ['v1.0.*', '1.x', '^1.0.0', '>=1.0.0-0', '>3.0.0', '*'];
  const commits = [first, first.slice(0, 7), 'a'.repeat(40), 'missing'];
  await compareAnswers(
    'service-revisions',
    [
      ...[...revisions, ...ranges, ...commits].map((revision) => resolve(revision)),
      resolve('2.*', { tagPrefix: 'component/' }),
      resolve('v1.0.0', { tagPrefix: 'component/' }),
      ['listRefs', { repo }],
      ['listRefs', { repo: { repo: '' } }],
      ['listRefs', {}],
      ['listRefs', { repo: { repo: `${URL}/missing` } }],
      ...[first, second, first.slice(0, 7)].map(
        (revision): ServiceCall => ['getRevisionMetadata', { repo, revision }],
      ),
      ['getRevisionMetadata', { repo, revision: 'master' }],
      ['testRepository', { repo }],
      ['testRepository', { repo: { repo: `${URL}/missing` } }],
      ['testRepository', { repo: { repo: repo.repo, type: 'unknown' } }],
    ],
    { root },
  );
});

test('files and directories', async () => {
  const files = (path: string, NewGitFileGlobbingEnabled = false): ServiceCall => [
    'getGitFiles',
    { repo, revision: 'master', path, NewGitFileGlobbingEnabled },
  ];
  const patterns = [
    '',
    '**/config.json',
    'environments/*',
    'environments/*/config.json',
    'plain/*.yaml',
    '*.yaml',
  ];
  // The original has the same cache entry for both kinds of globs.
  await compareAnswers(
    'service-files-doublestar',
    [...patterns, '.hidden/*', 'missing/*', '['].map((pattern) => files(pattern, true)),
    { root },
  );
  await compareAnswers(
    'service-files',
    [
      ...patterns.map((pattern) => files(pattern)),
      files('missing/*'),
      ['getGitFiles', { repo, revision: 'missing', path: '*' }],
      ['getGitDirectories', { repo, revision: 'master' }],
      ['getGitDirectories', { repo, revision: 'stable' }],
      ['getGitDirectories', { repo, revision: 'missing' }],
      ['listApps', { repo, revision: 'master' }],
      ['listApps', { repo, revision: 'master', enabledSourceTypes: { Helm: false } }],
    ],
    { root },
  );
});

test('manifests', { skip: missingTool('helm') || missingTool('kustomize') }, async () => {
  const fails = manifests('broken');
  await compareAnswers(
    'service-manifests',
    [
      manifests('plain'),
      manifests('plain', { revision: 'stable' }),
      manifests('plain', { revision: 'v1.1.0' }),
      manifests('plain', { revision: second, noCache: true }),
      manifests('plain', {}, { targetRevision: '1.0.*' }),
      manifests('plain', {}, { directory: { recurse: true } }),
      manifests('plain', { trackingMethod: 'annotation', installationID: 'one' }),
      manifests('chart'),
      manifests('chart', {}, { helm: { valueFiles: ['values-production.yaml'], releaseName: 'other' } }),
      manifests('chart', {}, { helm: { valueFiles: ['../../../../etc/passwd'] } }),
      manifests('chart', {}, { helm: { valueFiles: ['missing-*.yaml'] } }),
      manifests('chart', {}, { helm: { valueFiles: ['missing.yaml'] } }),
      manifests('overlay'),
      manifests(
        'overlay',
        {},
        { kustomize: { nameSuffix: '-new', images: ['registry.example.com/guestbook:v2'] } },
      ),
      manifests('jsonnet'),
      manifests('jsonnet', {}, { directory: { jsonnet: { tlas: [{ name: 'name', value: 'other' }] } } }),
      manifests('missing'),
      manifests('../plain'),
      manifests('plain', { revision: 'missing' }),
      // The third failure in a row pauses generation.
      ...[fails, fails, fails, fails, fails],
      [
        'generateManifest',
        { repo: { repo: `${URL}/escaping` }, applicationSource: { repoURL: `${URL}/escaping`, path: 'app' } },
      ],
    ],
    { root },
  );
});

test('several sources', { skip: missingTool('helm') }, async () => {
  const target = (TargetRevision: string, name = 'values'): object => ({
    Repo: { repo: `${URL}/${name}`, type: 'git' },
    TargetRevision,
    Chart: '',
  });
  const multi = (helm: object, refSources: object, more: object = {}): ServiceCall =>
    manifests('chart', { hasMultipleSources: true, revision: 'master', refSources, ...more }, { helm });
  const production = { valueFiles: ['$values/production.yaml'] };
  const note = { fileParameters: [{ name: 'file', path: '$values/note.txt' }] };
  await compareAnswers(
    'service-several-sources',
    [
      multi(production, { $values: target('master') }),
      multi(production, { $values: target('old') }),
      multi(production, { $values: target(oldValues) }),
      multi(note, { $values: target('old') }),
      multi(production, {}),
      multi(production, { $other: target('master') }),
      multi(production, { $values: target('missing') }),
      multi(production, { $values: { ...target('master'), Chart: 'guestbook' } }),
      multi(
        { valueFiles: ['$values/chart/values-production.yaml'] },
        { $values: target('master', 'guestbook') },
      ),
      // Without "noCache" the original forgets the name of the revision.
      multi(
        { valueFiles: ['$values/chart/values-production.yaml'] },
        { $values: target('stable', 'guestbook') },
        { noCache: true },
      ),
      multi({ valueFiles: ['$values/link.yaml'] }, { $values: target('master', 'escaping') }),
      multi({ valueFiles: ['$values/../guestbook/chart/values.yaml'] }, { $values: target('master') }),
      [
        'generateManifest',
        {
          repo,
          hasMultipleSources: true,
          revision: 'master',
          applicationSource: { repoURL: repo.repo, ref: 'values' },
        },
      ],
      [
        'generateManifest',
        { repo, hasMultipleSources: true, revision: 'stable', applicationSource: { repoURL: repo.repo } },
      ],
      // Without "noCache" the original always uses the default branch of the other repository.
      [
        'getAppDetails',
        {
          repo,
          noCache: true,
          appName: 'my-app',
          source: source('chart', { targetRevision: 'master', helm: production }),
          refSources: { $values: target('old') },
        },
      ],
    ],
    { root },
  );
});

test('details of applications', { skip: missingTool('helm') || missingTool('kustomize') }, async () => {
  const details = (path: string, more: object = {}, sourceFields: object = {}): ServiceCall => [
    'getAppDetails',
    { repo, appName: 'my-app', source: source(path, { targetRevision: 'master', ...sourceFields }), ...more },
  ];
  await compareAnswers(
    'service-details',
    [
      details('plain'),
      details('chart'),
      details('chart'),
      details('chart', { noCache: true }, { helm: { valueFiles: ['values-production.yaml'] } }),
      details('chart', {}, { helm: { valueFiles: ['missing.yaml'] } }),
      details('chart', {}, { helm: { valueFiles: ['../../values.yaml'] } }),
      details('chart', {}, { helm: { fileParameters: [{ name: 'file', path: 'values.yaml' }] } }),
      // The original has the same cache entry with and without the types.
      details('chart', { enabledSourceTypes: { Helm: false }, noCache: true }),
      details('overlay'),
      details('overlay', {}, { kustomize: { images: ['registry.example.com/guestbook:v2'] } }),
      details('jsonnet'),
      details('missing'),
      details('plain', {}, { targetRevision: 'missing' }),
    ],
    { root },
  );
});

test('changes between revisions', async () => {
  const update = (paths: string[], more: object = {}): ServiceCall => [
    'updateRevisionForPaths',
    {
      repo,
      appName: 'my-app',
      namespace: 'guestbook',
      appLabelKey: 'app.kubernetes.io/instance',
      applicationSource: source('plain'),
      revision: 'master',
      syncedRevision: first,
      paths,
      ...more,
    },
  ];
  await compareAnswers(
    'service-changes',
    [
      update([]),
      update(['plain']),
      update(['chart']),
      update(['chart', 'plain/service.yaml']),
      update(['chart'], { revision: first }),
      update(['chart'], { revision: 'missing' }),
      update(['chart'], { syncedRevision: 'a'.repeat(40) }),
      update(['chart'], { repo: { repo: 'oci://registry.example.com/guestbook', type: 'oci' } }),
    ],
    { root },
  );
});
