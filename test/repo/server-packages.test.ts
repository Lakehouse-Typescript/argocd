/** The repo server with Helm repositories and OCI registries, compared with the original. */
import { equal } from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { TestRepository, temporaryDirectory } from '../git/support.ts';
import {
  compareAnswers,
  pushImage,
  requestsOf,
  type ServiceCall,
  startPackageServer,
  startRepoServer,
  type TestImage,
} from './service-support.ts';
import { createTar, missingTool, type TarEntry } from './support.ts';

const root = temporaryDirectory();
const host = await startPackageServer(root);
const CREDENTIALS = { username: 'jane', password: 'secret' };

function writeFiles(directory: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), content);
  }
}

const pack = (files: Record<string, string>, ...more: TarEntry[]): Buffer =>
  gzipSync(createTar(...Object.entries(files).map(([name, content]) => ({ name, content })), ...more));

const chartFiles = (version: string, name = 'guestbook'): Record<string, string> => ({
  [`${name}/Chart.yaml`]: `apiVersion: v2
name: ${name}
version: ${version}
description: Collects greetings
home: https://example.com/guestbook
maintainers: [{name: Jane Doe, email: jane@example.com}, {name: John}]
`,
  [`${name}/values.yaml`]: 'greeting: hello\n',
  [`${name}/templates/settings.yaml`]: `apiVersion: v1
kind: ConfigMap
metadata: {name: "{{ .Release.Name }}-{{ .Chart.Name }}"}
data: {greeting: {{ .Values.greeting | quote }}, version: {{ .Chart.Version | quote }}}
`,
});

/** A repository with several versions of a chart. */
function chartRepository(path: string): void {
  const versions = ['1.0.0', '1.2.0', '2.0.0-rc.1', '1.10.0'];
  const files = Object.fromEntries(
    versions.map((version) => [`guestbook-${version}.tgz`, pack(chartFiles(version))]),
  );
  const link = { name: 'linked/templates/passwd.yaml', type: '2', target: '../../../../../../etc/passwd' };
  writeFiles(join(root, 'charts', path), {
    ...files,
    'linked-1.0.0.tgz': pack(chartFiles('1.0.0', 'linked'), link),
    'index.yaml': `apiVersion: v1
entries:
  guestbook:
${versions.map((version) => `  - {name: guestbook, version: ${version}, urls: [guestbook-${version}.tgz]}`).join('\n')}
  linked:
  - {name: linked, version: 1.0.0, urls: [linked-1.0.0.tgz]}
  gone:
  - {name: gone, version: 1.0.0, urls: [gone-1.0.0.tgz]}
`,
  });
}
chartRepository('public');
chartRepository('private');
writeFiles(join(root, 'charts', 'broken'), { 'index.yaml': 'entries: [\n' });

const FILES = {
  'app/settings.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: guestbook}\n',
  'app/more/config.json': '{}',
  '.hidden/config.json': '{}',
  'top.json': '[]',
};
const LAYER = 'application/vnd.oci.image.layer.v1.tar+gzip';
const image = (content: Buffer, mediaType = LAYER, more: Partial<TestImage> = {}): TestImage => ({
  layers: [{ content, mediaType }],
  ...more,
});
const CHART_LAYER = 'application/vnd.cncf.helm.chart.content.v1.tar+gzip';
const chartImage = (version: string): TestImage =>
  image(pack(chartFiles(version)), CHART_LAYER, {
    configType: 'application/vnd.cncf.helm.config.v1+json',
    config: JSON.stringify({ apiVersion: 'v2', name: 'guestbook', version }),
  });
const annotations = Object.fromEntries(
  ['created', 'authors', 'url', 'documentation', 'source', 'version', 'description'].map((name) => [
    `org.opencontainers.image.${name}`,
    `the ${name}`,
  ]),
);
for (const name of ['guestbook', 'basic/guestbook', 'token/guestbook']) {
  for (const tag of ['1.0.0', '1.1.0', '2.0.0', 'latest'])
    pushImage(root, name, tag, image(pack(FILES), LAYER, { annotations }));
}
pushImage(
  root,
  'guestbook',
  'plain-tar',
  image(createTar({ name: 'a.json', content: '{}' }), LAYER.replace('+gzip', '')),
);
pushImage(root, 'guestbook', 'two-layers', {
  layers: [...image(pack(FILES)).layers, ...image(pack({ b: '' })).layers],
});
pushImage(root, 'guestbook', 'no-layers', { layers: [] });
pushImage(root, 'guestbook', 'other-type', image(pack(FILES), 'text/plain'));
pushImage(
  root,
  'guestbook',
  'linked',
  image(pack(FILES, { name: 'link', type: '2', target: '/etc/passwd' })),
);
pushImage(root, 'guestbook', 'climbing', image(pack({ '../outside': 'x' })));
for (const name of ['charts/guestbook', 'basic/charts/guestbook', 'token/charts/guestbook']) {
  for (const version of ['1.0.0', '1.2.0', '1.3.0_build'])
    pushImage(root, name, version, chartImage(version.replace('_', '+')));
}

const places = { root, host };

const generate = (repo: object, applicationSource: object, more: object = {}): ServiceCall => [
  'generateManifest',
  { repo, appName: 'my-app', namespace: 'guestbook', applicationSource, ...more },
];
const resolve = (repo: object, source: object, ambiguousRevision: string): ServiceCall => [
  'resolveRevision',
  { repo, app: { spec: { source } }, ambiguousRevision },
];

test('Helm repositories', { skip: missingTool('helm') }, async () => {
  const repo = { repo: 'http://@server@/charts/public', type: 'helm' };
  const privateRepo = { repo: 'http://@server@/charts/private', type: 'helm' };
  const source = (chart: string, targetRevision: string, more: object = {}): object => ({
    repoURL: repo.repo,
    chart,
    targetRevision,
    ...more,
  });
  await compareAnswers(
    'service-helm',
    [
      ['getHelmCharts', { repo }],
      ['getHelmCharts', { repo: privateRepo }],
      ['getHelmCharts', { repo: { ...privateRepo, ...CREDENTIALS } }],
      ['getHelmCharts', { repo: { repo: 'http://@server@/charts/missing' } }],
      ['getHelmCharts', { repo: { repo: 'http://@server@/charts/broken' } }],
      ...['1.2.0', '1.*', '*', '>=2.0.0-0', '>5.0.0', 'latest', ''].map((revision) =>
        resolve(repo, source('guestbook', ''), revision),
      ),
      resolve(repo, source('unknown', ''), '1.*'),
      ['getRevisionChartDetails', { repo, name: 'guestbook', revision: '1.2.0' }],
      ['getRevisionChartDetails', { repo, name: 'guestbook', revision: '^1.0.0' }],
      ['getRevisionChartDetails', { repo, name: 'unknown', revision: '^1.0.0' }],
      generate(repo, source('guestbook', '1.*')),
      generate(repo, source('guestbook', '1.0.0', { helm: { values: 'greeting: good morning' } })),
      generate(repo, source('guestbook', '1.0.0'), { noCache: true }),
      generate(repo, source('guestbook', '1.0.0', { helm: { valueFiles: ['missing.yaml'] } })),
      generate(repo, source('guestbook', '1.0.0', { helm: { valueFiles: ['../../outside.yaml'] } })),
      generate({ ...privateRepo, ...CREDENTIALS }, source('guestbook', '1.0.0')),
      [
        'getAppDetails',
        {
          repo,
          appName: 'my-app',
          source: source('guestbook', '1.*', { helm: { parameters: [{ name: 'a', value: 'b' }] } }),
        },
      ],
      ['testRepository', { repo }],
      ['testRepository', { repo: privateRepo }],
      ['testRepository', { repo: { ...repo, enableOCI: true } }],
    ],
    places,
  );
});

test('OCI images', async () => {
  const at = (name: string): object => ({
    repo: `oci://@server@/${name}`,
    type: 'oci',
    insecureOCIForceHttp: true,
  });
  const repo = at('guestbook');
  const source = (targetRevision: string, path = 'app'): object => ({
    repoURL: 'oci://@server@/guestbook',
    targetRevision,
    path,
  });
  const files = (glob: string, revision = 'latest'): ServiceCall => ['getOciFiles', { repo, revision, glob }];
  await compareAnswers(
    'service-oci',
    [
      ['listOciTags', { repo }],
      ['listOciTags', { repo: at('missing') }],
      ['listOciTags', { repo: at('basic/guestbook') }],
      ['listOciTags', { repo: { ...at('basic/guestbook'), ...CREDENTIALS } }],
      ['listOciTags', { repo: { ...at('token/guestbook'), ...CREDENTIALS } }],
      ['listOciTags', { repo: { ...at('token/guestbook'), ...CREDENTIALS, password: 'wrong' } }],
      ['listOciTags', { repo: { repo: 'oci://' } }],
      ...['1.0.0', '1.*', '>5.0.0', 'latest', 'missing', '', 'not valid', `sha256:${'0'.repeat(64)}`].map(
        (revision) => resolve(repo, source(''), revision),
      ),
      ['getOciMetadata', { repo, revision: 'latest' }],
      ['getOciMetadata', { repo, revision: 'plain-tar' }],
      ['getOciMetadata', { repo, revision: 'missing' }],
      generate(repo, source('latest')),
      generate(repo, source('1.*', '.')),
      generate(repo, source('1.0.0', 'missing')),
      generate(repo, source('1.0.0', '../app')),
      generate(repo, source('1.0.0'), { noCache: true }),
      ...['two-layers', 'no-layers', 'other-type', 'linked', 'climbing', 'missing'].map((tag) =>
        generate(repo, source(tag)),
      ),
      generate({ ...at('token/guestbook'), ...CREDENTIALS }, source('latest')),
      ['getAppDetails', { repo, appName: 'my-app', source: source('latest') }],
      ...['*', '**', '**/*.json', '.', 'app/*', 'missing', '['].map((glob) => files(glob)),
      files('*', 'plain-tar'),
      files('*', 'missing'),
      ['getOciDirectories', { repo, revision: 'latest' }],
      ['getOciDirectories', { repo, revision: 'missing' }],
      ['testRepository', { repo }],
      ['testRepository', { repo: { ...at('basic/guestbook'), ...CREDENTIALS } }],
      ['testRepository', { repo: { repo: 'oci://@server@' } }],
    ],
    places,
  );
});

test('Helm charts in OCI registries', { skip: missingTool('helm') }, async () => {
  const at = (name: string, more: object = {}): object => ({
    repo: `@server@/${name}`,
    type: 'helm',
    enableOCI: true,
    insecureOCIForceHttp: true,
    ...more,
  });
  const repo = at('charts');
  const source = (targetRevision: string, chart = 'guestbook'): object => ({
    repoURL: '@server@/charts',
    chart,
    targetRevision,
  });
  await compareAnswers(
    'service-helm-oci',
    [
      ...['1.0.0', '1.*', '>1.2.0', '>5.0.0'].map((revision) => resolve(repo, source(''), revision)),
      resolve(repo, source('', 'missing'), '1.*'),
      resolve(at('basic/charts', CREDENTIALS), source(''), '1.*'),
      resolve(at('token/charts', CREDENTIALS), source(''), '1.*'),
      generate(repo, source('1.0.0')),
      generate(repo, source('1.*')),
      generate(at('basic/charts', CREDENTIALS), source('1.0.0')),
      ['getRevisionChartDetails', { repo, name: 'guestbook', revision: '1.2.0' }],
      ['getAppDetails', { repo, appName: 'my-app', source: source('1.0.0') }],
      ['testRepository', { repo }],
      ['testRepository', { repo: at('charts', CREDENTIALS) }],
    ],
    places,
  );
});

test('a chart with dependencies and values from a Git repository', {
  skip: missingTool('helm'),
}, async () => {
  const dependsOn = (repository: string): string =>
    `{apiVersion: v2, name: simple, version: 1.0.0, dependencies: [{name: guestbook, version: 1.x, repository: "${repository}"}]}`;
  const git = new TestRepository(join(root, 'umbrella'));
  git.commit({
    'chart/Chart.yaml': `apiVersion: v2
name: umbrella
version: 1.0.0
dependencies:
- {name: guestbook, version: 1.x, repository: "http://${host}/charts/private"}
- {name: guestbook, alias: other, version: 1.2.0, repository: "oci://${host}/charts"}
`,
    'simple/Chart.yaml': dependsOn(`http://${host}/charts/public`),
    'named/Chart.yaml': dependsOn('@private'),
    'alias/Chart.yaml': dependsOn('alias:private'),
    'registry/Chart.yaml': dependsOn(`oci://${host}/charts`),
    'protected/Chart.yaml': dependsOn(`oci://${host}/basic/charts`),
    'values.yaml': 'greeting: from git\n',
  });
  const repo = { repo: 'file://@fixtures@/umbrella', type: 'git' };
  const repos = [
    { repo: 'http://@server@/charts/private', type: 'helm', name: 'private', ...CREDENTIALS },
    { repo: '@server@/charts', type: 'helm', name: 'registry', enableOCI: true, insecureOCIForceHttp: true },
  ];
  const registry = { insecureOCIForceHttp: true, enableOCI: true };
  const helmRepoCreds = [{ url: '@server@', ...CREDENTIALS, ...registry }];
  const [other] = repos;
  const umbrella = (path: string, more: object = {}): ServiceCall =>
    generate(repo, { repoURL: repo.repo, path, targetRevision: 'master' }, more);
  const chart = { repoURL: 'http://@server@/charts/public', chart: 'guestbook', targetRevision: '1.0.0' };
  const several = {
    hasMultipleSources: true,
    refSources: { $git: { Repo: repo, TargetRevision: 'master', Chart: '' } },
  };
  await compareAnswers(
    'service-dependencies',
    [
      umbrella('chart', { repos }),
      umbrella('chart'),
      umbrella('simple'),
      umbrella('named', { repos }),
      umbrella('named', { repos: [{ ...other, password: 'wrong' }], noCache: true }),
      umbrella('named', { noCache: true }),
      umbrella('alias', { repos }),
      umbrella('registry', { repos }),
      umbrella('protected', { helmRepoCreds }),
      umbrella('protected', {
        repos: [{ repo: '@server@', type: 'helm', ...CREDENTIALS, ...registry }],
        noCache: true,
      }),
      generate(
        { repo: chart.repoURL, type: 'helm' },
        { ...chart, helm: { valueFiles: ['$git/values.yaml'] } },
        several,
      ),
    ],
    { ...places, areCommitsStable: false },
  );
});

test('packages and indexes are downloaded once', { skip: missingTool('helm') }, async () => {
  const server = await startRepoServer();
  const count = (part: string): number => requestsOf(root).filter((line) => line.includes(part)).length;
  const before = {
    index: count('/charts/public/index.yaml'),
    chart: count('/charts/public/guestbook-1.0.0.tgz'),
  };
  const request = (appName: string, noCache = false) => ({
    repo: { repo: `http://${host}/charts/public`, type: 'helm' },
    appName,
    noCache,
    applicationSource: {
      repoURL: `http://${host}/charts/public`,
      chart: 'guestbook',
      targetRevision: '~1.0',
    },
  });
  await Promise.all(['one', 'two', 'three'].map((name) => server.generateManifest(request(name))));
  // Helm itself reads the index a second time.
  equal(count('/charts/public/index.yaml') - before.index, 2);
  equal(count('/charts/public/guestbook-1.0.0.tgz') - before.chart, 1);
  await server.generateManifest(request('one', true));
  equal(count('/charts/public/guestbook-1.0.0.tgz') - before.chart, 2);
});
