// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are variables of the build environment
/** Options, overrides and variables of application sources, compared with the answers of the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ApplicationSource,
  ApplicationSourceHelm,
  ApplicationSourcePlugin,
  Env,
} from '../../src/api/types.ts';
import { errorMessage } from '../../src/errors.ts';
import { stringifyJson } from '../../src/json/index.ts';
import { pluginEnvironment, substitute } from '../../src/repo/environment.ts';
import {
  allowsConcurrentProcessing,
  explicitSourceType,
  inlineValues,
  mergeSourceOverrides,
  plainKubeVersion,
} from '../../src/repo/source.ts';
import { Workspace, withoutYamlReason } from './support.ts';

const workspace = new Workspace('reposerver');

test('variables are substituted like in Go', () => {
  const env: Env = [
    { name: 'FOO', value: 'foo-value' },
    { name: 'BAR', value: '$FOO' },
    { name: '1', value: 'one' },
    { name: 'with space', value: 'space' },
    { name: 'FOO', value: 'last' },
    { name: '$', value: 'never' },
  ];
  const texts = [
    '',
    '$',
    '$$',
    '$$$',
    '$FOO',
    '${FOO}',
    '$FOO$BAR',
    '$FOO-$BAR',
    '${FOO',
    '${',
    '${}',
    '$${FOO}',
  ];
  texts.push(
    '$1',
    '$12',
    '${12}',
    '$_x',
    'a$',
    '$ä',
    '${with space}',
    '${FOO}}',
    '{$FOO}',
    '$FOOBAR',
    '$-x',
    '${*}',
  );
  texts.push(
    '$(FOO)',
    'https://$FOO.example.com/${BAR}/',
    '\\$FOO',
    '${${FOO}}',
    '$ FOO',
    '$MISSING!',
    '$FOO\n$BAR',
  );
  const answers = workspace.answers(
    'substitute',
    'source.envsubst',
    texts.map((Text) => ({ Text, Env: env })),
  );
  for (const [index, text] of texts.entries()) {
    assert.equal(substitute(text, env), answers[index]?.result, JSON.stringify(text));
  }
  const hostile = '${'.repeat(200_000);
  assert.equal(substitute(hostile, env), '');
});

test('parameters of plugins become variables', () => {
  const cases = [
    [],
    [{ name: 'a' }],
    [
      { name: 'my-param.x', string: 'a b' },
      { name: 'empty', string: '' },
    ],
    [
      { name: 'list', array: ['a', '', '<c>'] },
      { name: 'none', array: [] },
    ],
    [
      { name: 'map', map: { 'key-1': 'v' } },
      { name: 'nothing', map: {} },
    ],
    [{ name: 'straße-ı-é-😀', string: 'x' }],
    [{ string: 'no name' }],
  ];
  const answers = workspace.answers('plugin-parameters', 'source.pluginEnv', cases);
  for (const [index, parameters] of cases.entries()) {
    const plugin = JSON.parse(stringifyJson({ parameters })) as ApplicationSourcePlugin;
    assert.deepEqual(pluginEnvironment([], plugin), answers[index]?.result, stringifyJson(parameters));
  }
  const plugin = { env: [{ name: 'X', value: '${ARGOCD_APP_NAME}-$ARGOCD_ENV_Y' }] };
  assert.deepEqual(pluginEnvironment(['ARGOCD_APP_NAME=guestbook'], plugin), [
    'ARGOCD_APP_NAME=guestbook',
    'ARGOCD_ENV_X=guestbook-',
    'ARGOCD_APP_PARAMETERS=null',
  ]);
});

test('values in the source', () => {
  const cases: ApplicationSourceHelm[] = [
    {},
    { values: 'a: b\n' },
    { valuesObject: { b: [1, 'x', null], a: { c: '1', d: 1e21, e: 0.1 } }, values: 'ignored' },
    { valuesObject: {} },
  ];
  const answers = workspace.answers('inline-values', 'source.valuesYAML', cases);
  assert.deepEqual(
    cases.map(inlineValues),
    answers.map(({ result }) => result),
  );
});

test('overrides in the repository', async () => {
  const base: ApplicationSource = { repoURL: 'https://example.com/r', path: 'p' };
  const helm: ApplicationSource = {
    ...base,
    helm: {
      parameters: [{ name: 'a', value: 'b', forceString: true }],
      valuesObject: { a: 1 },
      valueFiles: ['a'],
    },
  };
  const kustomize: ApplicationSource = { ...base, kustomize: { namePrefix: 'a', commonLabels: { a: '1' } } };
  const overrides: [string, ApplicationSource][] = [
    [
      'helm: {parameters: [{name: c}, {name: d}], valuesObject: null, valueFiles: null, releaseName: x}',
      helm,
    ],
    ['kustomize: null', kustomize],
    ['kustomize: {commonLabels: {b: "2", a: null}, namePrefix: null, images: [a, b]}', kustomize],
    ['kustomize: {commonLabels: {b: 2}}', kustomize],
    ['kustomize: {replicas: [{name: x, count: 2}, {name: y, count: "3"}]}', kustomize],
    ['kustomize: {images: 3, replicas: 4}', base],
    ['helm: {valueFiles: abc}', helm],
    ['helm: [1]', base],
    ['- a', base],
    ['a: b\n c: [', base],
    ['', base],
    ['null', base],
    ['chart: q\npath: other\nrepoURL: x\ntargetRevision: y\nref: z\nname: n\ntagPrefix: t\nunknown: 1', base],
    ['directory: {jsonnet: {tlas: [{name: a, value: b, code: "yes"}]}}', base],
    ['directory: {recurse: true, jsonnet: {extVars: [{name: a, value: b, code: true}], libs: [x]}}', base],
    ['directory: {recurse: 1}', base],
    ['plugin: {name: x, env: [{name: a, value: b}]}', base],
    ['helm: {valuesObject: {a: {b: null, c: 1}}}', helm],
    ['helm: {}', base],
  ];
  const parameters = overrides.map(([text, source], index) => {
    workspace.write({ [`overrides/${index}/.argocd-source.yaml`]: text });
    return { App: `@fixtures@/overrides/${index}`, Name: 'app', Source: source };
  });
  for (const name of ['multi', 'single-app-only', 'single-global']) {
    parameters.push({ App: `@fixtures@/reposerver/app-parameters/${name}`, Name: 'testapp', Source: base });
  }
  const answers = workspace.answers('overrides', 'source.merge', parameters);
  for (const [index, { App, Name, Source }] of parameters.entries()) {
    const { result, error } = answers[index] ?? {};
    const label = overrides[index]?.[0] ?? App;
    try {
      const path = App.replace('@fixtures@', workspace.root);
      const source = await mergeSourceOverrides(Source, path, Name);
      const type = explicitSourceType(source) ?? 'Directory';
      if (error !== undefined) assert.fail(`${label}: expected ${error}`);
      const { source: expected, type: expectedType } = result as { source: ApplicationSource; type: string };
      assert.equal(stringifyJson(source), stringifyJson(expected), label);
      if (!App.includes('app-parameters')) assert.equal(type, expectedType, label);
    } catch (failure) {
      if (failure instanceof assert.AssertionError) throw failure;
      const message = workspace.anonymous(errorMessage(failure));
      const prefix = message.startsWith('multiple') ? '' : 'error while parsing source parameters: ';
      assert.equal(withoutYamlReason(prefix + message), withoutYamlReason(error ?? ''), label);
    }
  }
});

test('versions of Kubernetes', () => {
  assert.equal(plainKubeVersion(''), '');
  assert.equal(plainKubeVersion('v1.31.2-gke.100+x'), '1.31.2');
  assert.equal(plainKubeVersion('1.30'), '1.30');
  assert.equal(plainKubeVersion(' 1.08.0'), '1.8.0');
  assert.throws(() => plainKubeVersion('abc'), {
    message: 'could not parse kubernetes version abc: could not parse "abc" as version',
  });
  assert.throws(() => plainKubeVersion('1'), /illegal version string "1"/);
  assert.throws(() => plainKubeVersion('01.2'), /illegal zero-prefixed version component "01" in "01.2"/);
});

test('sources that change files need the repository for themselves', () => {
  const allows = (kustomize: ApplicationSource['kustomize']): boolean =>
    allowsConcurrentProcessing({ repoURL: 'x', ...(kustomize ? { kustomize } : {}) });
  assert.ok(allows(undefined));
  assert.ok(allows({}));
  assert.ok(allows({ images: [], commonLabels: {}, version: 'v5' }));
  assert.ok(!allows({ images: ['a'] }));
  assert.ok(!allows({ namePrefix: 'a' }));
  assert.ok(!allows({ commonLabels: { a: 'b' } }));
  // The original forgets these, although they change the kustomization too.
  assert.ok(!allows({ replicas: [{ name: 'a', count: 1 }] }));
});
