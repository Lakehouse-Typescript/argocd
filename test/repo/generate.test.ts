/** Generates the manifests of many sources and compares them, byte for byte, with those of the original. */
import { deepEqual } from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { after, test } from 'node:test';
import type { ApplicationSource, ApplicationSourceHelm } from '../../src/api/types.ts';
import { AskPassServer } from '../../src/git/askpass.ts';
import { credentialContext } from '../../src/git/creds.ts';
import { silentLogger } from '../../src/log.ts';
import { generateManifests } from '../../src/repo/generate.ts';
import type { ManifestRequest } from '../../src/repo/types.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { missingTool, Workspace, withoutYamlReason } from './support.ts';

const REVISION = '6e3bb6e2a1a7e7c0b4f5d7f6f0b3c0d3b7a5e1c2';

interface Case extends Partial<Omit<ManifestRequest, 'applicationSource'>> {
  /** Directory of the application in the workspace. */
  app: string;
  /** Root of the repository; the directory of the application by default. */
  root?: string;
  source?: Partial<ApplicationSource>;
  maxSize?: number;
}

const store = await AskPassServer.start();
after(() => store.close());

function requestOf({ app, root, source, maxSize: _maxSize, ...request }: Case): ManifestRequest {
  return {
    repo: { repo: 'https://git.example.com/guestbook.git' },
    appName: 'guestbook',
    namespace: 'default',
    ...request,
    applicationSource: {
      repoURL: 'https://git.example.com/guestbook.git',
      path: root ? app : '.',
      ...source,
    },
  };
}

/** The original puts options from maps in random order. */
const sortedWords = (command: string): string =>
  command
    .replace(/\/tmp\/[0-9a-f-]{36}/, '<temp file with values from source.helm.values/valuesObject>')
    .split(' ')
    .sort()
    .join(' ');

/** Values that are part of the source go through a temporary file. */
const withoutTemporary = (message: string): string =>
  message.replace(/\/tmp\/(?:helm\w+\/file-0|[0-9a-f-]{36})/g, '<values>');

/** Compares the answers for some cases. Generating manifests can change files, so both sides get their own copy. */
async function compare(name: string, cases: readonly Case[], prepare?: (workspace: Workspace) => void) {
  const theirs = new Workspace('reposerver', 'helm', 'kustomize');
  const ours = new Workspace('reposerver', 'helm', 'kustomize');
  prepare?.(theirs);
  prepare?.(ours);
  const parameters = cases.map((item) => ({
    App: `@fixtures@/${item.app}`,
    Root: `@fixtures@/${item.root ?? item.app}`,
    Revision: REVISION,
    Request: requestOf(item),
    MaxSize: String(item.maxSize ?? 0),
  }));
  const expected = theirs.answers(name, 'generate', parameters);
  for (const [i, item] of cases.entries()) {
    const context = {
      appPath: ours.path(item.app),
      root: ours.path(item.root ?? item.app),
      revision: REVISION,
      credentials: credentialContext({ store }),
      maxCombinedSize: item.maxSize ?? 0,
      socketDirectory: ours.path('no-plugins'),
      excluded: [],
      logger: silentLogger,
    };
    let actual: unknown;
    try {
      const { manifests = [], commands = [], sourceType } = await generateManifests(requestOf(item), context);
      const texts = manifests.map((text) => ours.anonymous(text));
      actual = {
        manifests: texts,
        commands: commands.map((text) => ours.anonymous(sortedWords(text))),
        sourceType,
      };
    } catch (error) {
      actual = withoutTemporary(withoutYamlReason(ours.anonymous(causeText(error))));
    }
    const { result, error } = expected[i] ?? {};
    const { commands = [], manifests = [], sourceType } = (result ?? {}) as Record<string, string[]>;
    deepEqual(
      actual,
      error
        ? withoutTemporary(withoutYamlReason(error))
        : { manifests, commands: commands.map(sortedWords), sourceType },
      JSON.stringify(item),
    );
  }
}

const reposerver = (app: string, source?: Partial<ApplicationSource>, more: Partial<Case> = {}): Case => ({
  app: `reposerver/${app}`,
  ...(source ? { source } : {}),
  ...more,
});

test('directories', async () => {
  const names = [
    ...['concatenated', 'empty-list', 'json-list', 'null-list', 'weird-list', 'several-files', 'valid-json'],
    ...[
      'invalid-json',
      'invalid-manifests',
      'invalid-manifests-skipped',
      'invalid-metadata',
      'irrelevant-yaml',
    ],
    ...['nil-metadata-accessors', 'non-manifest-file', 'partially-valid-yaml', 'yaml-with-empty-document'],
    ...['utf-16', 'circular-link', 'in-bounds-link', 'link-to-nowhere', 'out-of-bounds-link', 'recurse'],
  ];
  const all = '{*.yml,*.yaml}';
  await compare('generate-directories', [
    ...names.map((name) => reposerver(name)),
    ...names.map((name) => reposerver(name, { directory: { recurse: true } }, { root: 'reposerver' })),
    reposerver('app-include-exclude', { directory: { recurse: true, include: 'subdir/*.yaml' } }),
    reposerver('app-include-exclude', { directory: { recurse: true, exclude: 'subdir/*' } }),
    reposerver('app-include-exclude', { directory: { recurse: true, include: all, exclude: 'nope*' } }),
    reposerver('non-manifest-file', { directory: { disableExtensionFilter: true } }),
    reposerver('several-files', {}, { maxSize: 300 }),
    reposerver('several-files', {}, { maxSize: 50 }),
    reposerver('concatenated', {}, { maxSize: 1 }),
    reposerver('missing'),
  ]);
});

test('tracking information', async () => {
  const labelKey = { appLabelKey: 'app.kubernetes.io/instance' };
  const cases: Partial<ManifestRequest>[] = [
    labelKey,
    { ...labelKey, trackingMethod: 'label' },
    { ...labelKey, trackingMethod: 'annotation' },
    { ...labelKey, trackingMethod: 'annotation+label', installationID: 'one' },
    { ...labelKey, trackingMethod: 'annotation', appName: `team_${'long'.repeat(20)}` },
    { ...labelKey, trackingMethod: 'annotation+label', appName: `team_${'long'.repeat(20)}` },
    { ...labelKey, appName: '' },
  ];
  const names = ['concatenated', 'invalid-metadata', 'nil-metadata-accessors', 'recurse', 'null-list'];
  await compare(
    'generate-tracking',
    names.flatMap((name) =>
      cases.map((request) => reposerver(name, { directory: { recurse: true } }, request)),
    ),
  );
});

test('jsonnet', async () => {
  const root = { root: 'reposerver' };
  const jsonnet = {
    extVars: [
      { name: 'extVarSimple', value: 'extVarSimple' },
      { name: 'extVarCode', value: '"extVarCode"', code: true },
    ],
    tlas: [
      { name: 'tlaString', value: '$ARGOCD_APP_NAME' },
      { name: 'tlaCode', value: '"tlaCode"', code: true },
    ],
  };
  await compare('generate-jsonnet', [
    reposerver('jsonnet-1'),
    reposerver('jsonnet-and-json'),
    reposerver('jsonnet', { directory: { jsonnet: { ...jsonnet, libs: ['jsonnet/vendor'] } } }, root),
    reposerver('jsonnet', { directory: { jsonnet: { ...jsonnet, libs: ['vendor'] } } }),
    reposerver('jsonnet', { directory: { jsonnet: { ...jsonnet, libs: ['../../../outside'] } } }, root),
    reposerver('jsonnet', { directory: { jsonnet: {} } }, root),
    reposerver('jsonnet-import-abs-outside'),
    reposerver('jsonnet-import-device-outside'),
    reposerver('jsonnet-import-traversal-outside'),
    reposerver('jsonnet-1', {}, { enabledSourceTypes: { Directory: false } }),
  ]);
});

test('source types and overrides', { skip: missingTool('kustomize') || missingTool('helm') }, async () => {
  const image = 'gcr.io/heptio-images/ks-guestbook-demo:0.3';
  await compare('generate-overrides', [
    reposerver('app-parameters/single-global', {}, { root: 'reposerver' }),
    reposerver('app-parameters/multi', {}, { appName: 'testapp', root: 'reposerver' }),
    reposerver('app-parameters/single-app-only', {}, { appName: 'testapp' }),
    reposerver('app-parameters/single-global-helm'),
    reposerver('kustomization_yaml', { kustomize: {}, helm: {} }),
    reposerver(
      'kustomization_yaml',
      { kustomize: { images: [image] } },
      { enabledSourceTypes: { Kustomize: false } },
    ),
    reposerver('kustomization_yaml', {}, { enabledSourceTypes: { Kustomize: false } }),
    reposerver('my-chart', { helm: {} }, { enabledSourceTypes: { Helm: false } }),
    reposerver('my-chart', {}, { enabledSourceTypes: { Helm: false, Kustomize: true } }),
    reposerver('Kustomization'),
    reposerver('kustomization_yml'),
    reposerver('invalid-kustomize'),
    reposerver('invalid-helm'),
  ]);
});

test('kustomize', { skip: missingTool('kustomize') }, async () => {
  const kustomize = (
    name: string,
    options?: ApplicationSource['kustomize'],
    more: Partial<Case> = {},
  ): Case => ({
    app: `kustomize/${name}`,
    source: options ? { kustomize: options } : {},
    ...more,
  });
  const name = 'kustomization_yaml';
  const patch =
    'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: nginx-deployment\nspec:\n  replicas: 7\n';
  const labels = { foo: 'bar', app: '$ARGOCD_APP_NAME' };
  const options = (BuildOptions: string) => ({ BuildOptions, BinaryPath: '', Versions: null });
  await compare('generate-kustomize', [
    kustomize(name),
    kustomize('Kustomization'),
    kustomize('kustomization_yml'),
    kustomize(name, { namePrefix: 'prefix-', nameSuffix: '-suffix' }),
    kustomize(name, { images: ['nginx:1.15.5', 'gcr.io/x=gcr.io/y:v2'] }),
    kustomize(name, {
      images: ['nginx@sha256:24a0c4b4a4c0eb97a1aabb8e29f18e917d05abfe1b7a7c07857230879ce7d3d3'],
    }),
    kustomize('force_common', { commonLabels: { foo: 'other' } }),
    kustomize('force_common', { commonLabels: labels, forceCommonLabels: true }),
    kustomize('force_common', { commonAnnotations: { one: 'two' } }),
    kustomize('force_common', {
      commonAnnotations: { one: '$ARGOCD_APP_REVISION_SHORT', two: 'a b, "c"' },
      commonAnnotationsEnvsubst: true,
      forceCommonAnnotations: true,
    }),
    kustomize('label_without_selector', { commonLabels: labels, labelWithoutSelector: true }),
    kustomize('label_without_selector', {
      commonLabels: labels,
      labelWithoutSelector: true,
      labelIncludeTemplates: true,
    }),
    kustomize(name, { replicas: [{ name: 'nginx-deployment', count: 2 }] }),
    kustomize(name, { replicas: [{ name: 'missing', count: '3' }] }),
    kustomize(name, { replicas: [{ name: 'nginx-deployment', count: 'many' }] }),
    kustomize(name, { namespace: 'custom' }),
    kustomize('kustomization_yaml_patches', { patches: [{ patch, target: { kind: 'Deployment' } }] }),
    kustomize('kustomization_yaml_patches_empty', {
      patches: [
        {
          patch: '[{"op":"replace","path":"/spec/replicas","value":3}]',
          target: { name: 'nginx-deployment' },
        },
        { patch, options: { allowNameChange: true } },
      ],
    }),
    kustomize('kustomization_yaml_components', { components: ['./components'] }),
    kustomize('kustomization_yaml_components', { components: ['./components', './missing'] }),
    kustomize('kustomization_yaml_components', {
      components: ['./components', './missing'],
      ignoreMissingComponents: true,
    }),
    kustomize(
      'kustomization_yaml_components_monorepo/envs/inseng-pdx-egert-sandbox/namespaces/inst-system/apps/hello-world',
      {
        components: ['../../../../../../kustomize/components/all'],
        ignoreMissingComponents: true,
      },
      { root: 'kustomize/kustomization_yaml_components_monorepo' },
    ),
    kustomize(name, {}, { kustomizeOptions: options('--load-restrictor LoadRestrictionsNone') }),
    kustomize(name, {}, { kustomizeOptions: options('--unknown-option') }),
    kustomize(name, { version: 'v1' }, { kustomizeOptions: options('') }),
    kustomize('missing', {}),
    reposerver(
      'kustomization_yaml',
      { kustomize: { images: ['a:b'] } },
      { appLabelKey: 'app', trackingMethod: 'label' },
    ),
  ]);
});

const helm = (app: string, options: ApplicationSource['helm'] = {}, more: Partial<Case> = {}): Case =>
  reposerver(app, { helm: options }, { root: 'reposerver', ...more });

test('helm', { skip: missingTool('helm') }, async () => {
  const chart = 'my-chart';
  const cluster = { kubeVersion: 'v1.31.2-gke.100', apiVersions: ['v1', 'apps/v1', 'example.com/v1/Thing'] };
  const helmDirectory = (
    name: string,
    options: ApplicationSource['helm'] = {},
    more: Partial<Case> = {},
  ): Case => ({
    app: `helm/${name}`,
    source: { helm: options },
    ...more,
  });
  await compare('generate-helm', [
    helm(chart),
    helm(chart, { valueFiles: ['my-chart-values.yaml'] }),
    helm(chart, { valueFiles: ['./my-chart-values.yaml', '/my-chart-2/my-chart-2-values.yaml'] }),
    helm(chart, { valueFiles: ['../my-chart-2/my-chart-2-values.yaml'] }),
    helm(chart, { valueFiles: ['../my-chart-2/my-chart-2-values.yaml'] }, { root: 'reposerver/my-chart' }),
    helm(chart, { valueFiles: ['my-chart-link.yaml'] }),
    helm('in-bounds-values-file-link', { valueFiles: ['values.yaml'] }),
    helm('out-of-bounds-values-file-link', { valueFiles: ['values.yaml'] }),
    helm(chart, { valueFiles: ['$ARGOCD_APP_NAME-values.yaml'] }),
    helm(chart, { valueFiles: ['missing.yaml'] }),
    helm(chart, { valueFiles: ['missing.yaml'], ignoreMissingValueFiles: true }),
    helm(chart, { valueFiles: ['https://example.com/values.yaml'] }),
    helm(chart, { valueFiles: ['file:///etc/passwd'] }, { helmOptions: { ValuesFileSchemes: ['https'] } }),
    helm(chart, { valueFiles: ['my-*.yaml'] }),
    helm(chart, { valueFiles: ['nothing-*.yaml'] }),
    helm(chart, { values: 'some: value\nother: [1, 2]\n' }),
    helm(chart, { valuesObject: { some: { deep: true } }, values: 'ignored: yes' }),
    helm(chart, { values: 'not: [valid' }),
    helm(chart, { releaseName: 'other' }),
    helm(chart, { releaseName: 'Not valid' }),
    helm(chart, {
      parameters: [
        { name: 'a.b', value: 'x,y' },
        { name: 'c', value: '01', forceString: true },
      ],
    }),
    helm(chart, {
      parameters: [
        { name: 'image', value: '$ARGOCD_APP_REVISION' },
        { name: 'l', value: '{1,2}' },
      ],
    }),
    helm(chart, { fileParameters: [{ name: 'config', path: 'test-file-param.yaml' }] }),
    helm(chart, { fileParameters: [{ name: 'config', path: '../../outside.txt' }] }),
    helm(chart, { fileParameters: [{ name: 'config', path: '../external/external-secret.txt' }] }),
    helm(chart, { namespace: 'other', kubeVersion: '1.30.0', apiVersions: ['a/v1'] }, cluster),
    helm(chart, {}, cluster),
    helm(chart, {}, { kubeVersion: 'abc' }),
    helm(chart, { version: 'v2' }),
    helm(chart, { version: 'v3' }),
    helm(chart, {}, { appName: 'team_with-namespace' }),
    helm('my-chart-2', { skipCrds: true, skipTests: true, skipSchemaValidation: true }),
    helm('simple-chart', { valueFiles: ['values.yaml'] }),
    helm('broken-schema-verification'),
    helm('broken-schema-verification', { skipSchemaValidation: true }),
    helm('invalid-helm'),
    helm('helm-with-local-dependency'),
    helm('missing'),
    helmDirectory('api-versions', {}, cluster),
    helmDirectory('api-versions', { apiVersions: ['sample/v2'] }),
    helmDirectory('crds'),
    helmDirectory('crds', { skipCrds: true }),
    helmDirectory('tests'),
    helmDirectory('tests', { skipTests: true }),
  ]);
});

test('hostile links', { skip: missingTool('helm') }, async () => {
  const prepare = (workspace: Workspace): void => {
    workspace.write({
      'secret/secret.yaml': 'secret: value\n',
      'repo/app/plain.yaml': 'a: b\nkind: A\napiVersion: v1\n',
    });
    workspace.write({ 'repo/chart/Chart.yaml': 'name: chart\nversion: 1.0.0\napiVersion: v2\n' });
    workspace.write({
      'repo/chart/templates/one.yaml': 'kind: A\napiVersion: v1\nmetadata: {name: "{{ .Values.secret }}"}\n',
    });
    symlinkSync('../../secret', workspace.path('repo/app/directory'));
    symlinkSync('../../secret/secret.yaml', workspace.path('repo/chart/values-link.yaml'));
    symlinkSync('../../secret', workspace.path('repo/chart/linked'));
    symlinkSync('app', workspace.path('repo/app-link'));
  };
  const chart = (options: ApplicationSourceHelm): Case => ({
    app: 'repo/chart',
    root: 'repo',
    source: { helm: options },
  });
  await compare(
    'generate-links',
    [
      { app: 'repo/app', root: 'repo', source: { directory: { recurse: true } } },
      { app: 'repo/app-link', root: 'repo' },
      { app: 'repo/app-link', root: 'repo', source: { directory: {} } },
      chart({ valueFiles: ['values-link.yaml'] }),
      chart({ valueFiles: ['linked/*.yaml'] }),
      chart({ valueFiles: ['*-link.yaml'] }),
      chart({ fileParameters: [{ name: 'secret', path: 'values-link.yaml' }] }),
    ],
    prepare,
  );
});
