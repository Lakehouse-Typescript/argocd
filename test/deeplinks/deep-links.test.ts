/** Compares the links for applications, resources and projects with those of the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, AppProject, Cluster } from '../../src/api/types.ts';
import { evaluateDeepLinks } from '../../src/deeplinks/index.ts';
import type { DeepLink } from '../../src/settings/manager.ts';
import { originalAnswers } from '../support/conformance.ts';

const application: Application = {
  metadata: { name: 'test', namespace: 'test' },
  spec: { destination: { server: 'test.example.com', namespace: 'testns' }, project: '' },
};
const annotated = (url: string): Application => ({
  ...application,
  metadata: {
    ...application.metadata,
    labels: { team: 'a' },
    annotations: { 'argocd.argoproj.io/managed-by-url': url, other: 'https://grafana.example.com' },
  },
  spec: {
    ...application.spec,
    project: 'test-project',
    source: { repoURL: 'https://git.example.com/a.git', path: 'x', targetRevision: 'main' },
    revisionHistoryLimit: 3,
  },
  status: {
    history: [{ id: 7, revision: 'abc', deployedAt: '2026-01-02T03:04:05Z' }],
    health: { status: 'Healthy' },
  } as Application['status'] & object,
});
const resource = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'test-cm', namespace: 'test-cm', labels: { 'test-label': 'cm-value' }, generation: 2 },
  data: { key: 'value1' },
  spec: { replicas: 3, ratio: 0.5 },
};
const cluster: Cluster = {
  server: 'test-svc.com',
  name: 'test-cluster',
  labels: { region: 'eu' },
  config: { bearerToken: 'secret', tlsClientConfig: { insecure: false } },
  shard: 2,
};
const project: AppProject = {
  metadata: { name: 'test-project', namespace: 'test-project' },
  spec: { sourceRepos: ['test-repo.git'] },
};

const URLS = [
  'http://example.com/{{ .application.metadata.name }}&{{ .resource.data.key }}&{{ index .project.spec.sourceRepos 0}}&{{ .cluster.name }}',
  'http://example.com/{{ .app.metadata.name }}&{{ .app.spec.destination.namespace }}',
  'http://example.com/{{ .cluster.name | replace "-" "_" }}&{{ first .project.spec.sourceRepos }}',
  'http://example.com/{{ index "invalid" .application.metadata.labels }}',
  '{{ .managedByURL }}/applications/{{ .app.metadata.name }}',
  '{{ .cluster.config }}{{ .cluster.info }}{{ .cluster.shard }}{{ .cluster.labels.region }}',
  '{{ .resource.spec.replicas }} {{ .resource.spec.ratio }} {{ add .resource.spec.replicas 1 }}',
  '{{ (first .app.status.history).id }} {{ .app.spec.revisionHistoryLimit }}',
  '{{ .app.status }}',
  '{{ .app.metadata }}',
  '{{ .project }}',
  '{{ .app | toJson }}',
  '{{ env "HOME" }}',
  '{{ expandenv "$HOME" }}',
  '{{ getHostByName "example.com" }}',
  '{{ .app.metadata.name | b64enc | upper }}',
  '{{ .missing.field }}',
  '{{ .missing }}',
  '{{ range .app.spec.sources }}x{{ end }}{{ if .app.metadata.labels }}y{{ end }}',
  '{{',
  '{{ unknown }}',
  'https://example.com/?a=<b>&c=%2F',
  '',
];
const CONDITIONS = [
  undefined,
  'application.metadata.name == "test" && project.metadata.name == "test-project"',
  'app.metadata.name matches "test1"',
  'application.metadata.test matches "test"',
  '1 + 1',
  'nil',
  'true',
  'resource.kind == "ConfigMap"',
  'resource.spec.replicas > 2',
  'app.metadata.labels["team"] == "a"',
  'managedByURL != nil',
  '"region" in cluster.labels',
  'cluster.config != nil',
  'any(app.status.history, {.id == 7})',
  'app.metadata.name startsWith',
  'unknown.name == "x"',
  'unknown == nil',
  'project.spec.sourceRepos[1] == ""',
  'len(app.spec.sources)',
];

const links: DeepLink[] = [
  ...URLS.map((url, index) => ({ url, title: `link ${index}`, description: 'text', iconClass: 'fa-book' })),
  ...CONDITIONS.map((condition, index) => ({
    url: 'https://example.com',
    title: `condition ${index}`,
    ...(condition !== undefined && { condition }),
  })),
];

test('an application without an annotation is managed by this Argo CD', () => {
  const [link] = links.filter(({ url }) => url.startsWith('{{ .managedByURL }}'));
  assert.ok(link);
  const urlFor = (app: Application): string | undefined =>
    evaluateDeepLinks([link], 'test', { application: app, managedByUrl: 'https://own.example.com' }).response
      .items?.[0]?.url;
  assert.equal(urlFor(application), 'https://own.example.com/applications/test');
  assert.equal(
    urlFor(annotated('https://argocd.example.com')),
    'https://argocd.example.com/applications/test',
  );
  assert.equal(urlFor(annotated('ftp://localhost')), 'https://own.example.com/applications/test');
});

test('links are the same as those of the original', () => {
  const worlds = [
    { application },
    { application, resource, cluster, project },
    { application: annotated('https://argocd.example.com'), resource, project },
    { application: annotated('ftp://localhost:8081'), cluster },
    { application: annotated(''), cluster },
    { project },
    {},
  ];
  const calls = worlds.map((world) => ({ op: 'deepLinks', p: { ...world, name: 'test', links } }));
  const answers = originalAnswers('deeplinks/links', calls, '/opt/oracle/bin/oracle-application-server');
  for (const [index, world] of worlds.entries()) {
    const { response, errors } = evaluateDeepLinks(links, 'test', world);
    const { result, error } = answers[index] ?? {};
    assert.equal(error, undefined);
    assert.deepEqual({ items: response.items, errors }, result, `world ${index}`);
  }
});
