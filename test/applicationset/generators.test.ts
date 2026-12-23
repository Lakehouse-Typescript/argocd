/** Generators without a server of their own, compared with the original. */

import type { KubernetesObject } from '../../src/kube/types.ts';
import { appSet, cluster, compareScenarios, configMap, generate, project, template } from './scenarios.ts';
import type { WorldInput } from './world.ts';

/** The same generators with both kinds of templates. */
const both = (
  name: string,
  generators: object[],
  {
    spec = {},
    metadata = {},
    ...world
  }: Omit<Partial<WorldInput>, 'steps'> & { spec?: object; metadata?: object } = {},
): Record<string, WorldInput> => ({
  [name]: generate(appSet({ generators, ...spec }, metadata), world),
  [`${name} (Go templates)`]: generate(appSet({ generators, goTemplate: true, ...spec }, metadata), world),
});

// ---------------------------------------------------------------------------------------------------------------

const CLUSTERS = [
  cluster('staging-01', 'https://staging-01.example.com', {
    labels: { environment: 'staging', org: 'foo' },
    annotations: { 'foo.argoproj.io': 'staging', 'argocd.argoproj.io/refresh': 'normal' },
  }),
  cluster('production_01/west', 'https://production-01.example.com', {
    labels: { environment: 'production', org: 'bar' },
    annotations: { 'foo.argoproj.io': 'production' },
    project: 'prod-project',
  }),
  cluster('some-really-long-server-url', 'https://some-really-long-url-that-will-exceed-63-characters.com', {
    labels: { environment: 'production', org: 'bar' },
  }),
];
const LOCAL = cluster('my-local', 'https://kubernetes.default.svc', { labels: { environment: 'local' } });

const VALUES = {
  lol1: 'lol',
  lol2: '{{values.lol1}}{{values.lol1}}',
  lol3: '{{values.lol2}}{{values.lol2}}{{values.lol2}}',
  foo: 'bar',
  bar: '{{ metadata.annotations.foo.argoproj.io }}',
  bat: '{{ metadata.labels.environment }}',
  aaa: '{{ server }}',
  'no-op': '{{ this-does-not-exist }}',
};
const GO_VALUES = {
  lol1: 'lol',
  lol2: '{{ .values.lol1 }}{{ .values.lol1 }}',
  foo: 'bar',
  bar: '{{ if not (empty .metadata) }}{{index .metadata.annotations "foo.argoproj.io" }}{{ end }}',
  bat: '{{ if not (empty .metadata) }}{{.metadata.labels.environment}}{{ end }}',
  aaa: '{{ .server }}',
  'no-op': '{{ .thisDoesNotExist }}',
};

const clusterScenarios = {
  ...both('list all clusters', [{ clusters: {} }], { objects: CLUSTERS }),
  ...both('list all clusters with one for the local cluster', [{ clusters: {} }], {
    objects: [...CLUSTERS, LOCAL],
  }),
  ...both(
    'clusters without a match',
    [{ clusters: { selector: { matchLabels: { environment: 'nope' } } } }],
    {
      objects: CLUSTERS,
    },
  ),
  ...both('clusters by label', [{ clusters: { selector: { matchLabels: { environment: 'production' } } } }], {
    objects: CLUSTERS,
  }),
  ...both(
    'clusters by expression',
    [
      {
        clusters: {
          selector: {
            matchExpressions: [
              { key: 'environment', operator: 'In', values: ['production', 'staging'] },
              { key: 'org', operator: 'NotIn', values: ['foo'] },
            ],
          },
          values: { name: 'baz' },
        },
      },
    ],
    { objects: CLUSTERS },
  ),
  ...both('clusters with an invalid selector', [
    { clusters: { selector: { matchExpressions: [{ key: 'a', operator: 'Like', values: ['x'] }] } } },
  ]),
  ...both(
    'clusters as a flat list',
    [{ clusters: { flatList: true, values: { a: 'b' }, selector: { matchLabels: { org: 'foo' } } } }],
    { objects: CLUSTERS },
  ),
  ...both('no clusters as a flat list', [
    { clusters: { flatList: true, selector: { matchLabels: { a: 'b' } } } },
  ]),
  'cluster values': generate(appSet({ generators: [{ clusters: { values: VALUES } }] }), {
    objects: CLUSTERS,
  }),
  'cluster values with Go templates': generate(
    appSet({ generators: [{ clusters: { values: GO_VALUES } }], goTemplate: true }),
    { objects: CLUSTERS },
  ),
  'cluster values with missing keys': generate(
    appSet({
      generators: [{ clusters: { values: { a: '{{ .metadata.labels.org }}{{ .nope }}' } } }],
      goTemplate: true,
      goTemplateOptions: ['missingkey=error'],
    }),
    { objects: CLUSTERS },
  ),
  'template that uses all parameters of clusters': generate(
    appSet({
      generators: [{ clusters: { selector: { matchLabels: { org: 'bar' } } } }],
      template: template('{{nameNormalized}}-{{metadata.labels.environment}}', {
        destination: { server: '{{server}}', namespace: '{{ project }}' },
      }),
    }),
    { objects: CLUSTERS },
  ),
};

// ---------------------------------------------------------------------------------------------------------------

const listScenarios = {
  ...both('list', [{ list: { elements: [{ cluster: 'cluster', url: 'url' }] } }]),
  ...both('list with objects', [
    { list: { elements: [{ cluster: 'cluster', url: 'url', values: { foo: 'bar', bar: 1 } }] } },
  ]),
  ...both('list with values of all types', [
    {
      list: { elements: [{ a: 1, b: 1.5, c: true, d: null, e: ['x', 2], f: 2 ** 60, g: 1e21 }] },
    },
  ]),
  ...both('list with a value that is no object', [{ list: { elements: [{ values: 'x' }] } }]),
  ...both('list with a nested value', [{ list: { elements: [{ values: { a: { b: 1 } } }] } }]),
  ...both('empty list', [{ list: { elements: [] } }]),
  ...both('list with an element that is no object', [{ list: { elements: ['a'] } }]),
  ...both('list with a number', [{ list: { elements: [3] } }]),
  ...both('list in YAML', [
    {
      list: {
        elementsYaml:
          '- cluster: cluster\n  url: url\n- cluster: other\n  n: 3\n  o: {a: 1}\n  t: 2020-01-01',
      },
    },
  ]),
  ...both('list in YAML and as elements', [
    { list: { elements: [{ a: 'b' }], elementsYaml: '[{"c": "d"}]', requeueAfterSeconds: 7 } },
  ]),
  ...both('list in YAML that is no list', [{ list: { elementsYaml: 'a: b' } }]),
  ...both('list in YAML with a text', [{ list: { elementsYaml: '- a' } }]),
  ...both('list in invalid YAML', [{ list: { elementsYaml: '- a: [' } }]),
  ...both('selector after a list', [
    {
      list: {
        elements: [{ cluster: 'a', values: { foo: 'bar' } }, { cluster: 'b' }, { cluster: 'with space!' }],
      },
      selector: { matchLabels: { cluster: 'a' } },
    },
    {
      list: { elements: [{ cluster: 'a', values: { foo: 'bar' } }, { cluster: 'b' }] },
      selector: { matchExpressions: [{ key: 'values.foo', operator: 'Exists' }] },
    },
    {
      list: { elements: [{ cluster: 'a b' }, { cluster: 'b' }] },
      selector: { matchExpressions: [{ key: 'cluster', operator: 'In', values: ['a b'] }] },
    },
    {
      list: { elements: [{ cluster: 'a', n: 5 }, { cluster: 'b' }] },
      selector: { matchExpressions: [{ key: 'n', operator: 'DoesNotExist' }] },
    },
  ]),
  ...both('selector with an unknown operator', [
    {
      list: { elements: [{ cluster: 'a' }] },
      selector: { matchExpressions: [{ key: 'cluster', operator: 'Gt', values: ['1'] }] },
    },
  ]),
  ...both('selector without values', [
    {
      list: { elements: [{ cluster: 'a' }] },
      selector: { matchExpressions: [{ key: 'cluster', operator: 'In' }] },
    },
  ]),
  ...both('selector with an invalid key', [
    { list: { elements: [{ cluster: 'a' }] }, selector: { matchLabels: { 'a b!': 'x' } } },
  ]),
};

// ---------------------------------------------------------------------------------------------------------------

const REPO = 'https://git.example.com/apps.git';
const DIRECTORIES = [
  'app1',
  'app2',
  'app_3',
  'p1/app4',
  'p1/p2/app5',
  'p1/p2/p3/app6',
  'charts/a.b',
  'app1/sub',
];
const FILES = {
  '**/config.json': {
    'cluster-config/production/config.json':
      '{"cluster": {"owner": "john.doe@example.com", "name": "production", "address": "https://kubernetes.default.svc", "inner": {"one": "two"}, "list": [1, {"a": "b"}, null]}, "key1": "val1", "key2": {"key2_1": "val2_1", "key2_2": {"key2_2_1": "val2_2_1"}}, "key3": 123, "f": 1.50, "big": 123456789012345678}',
    'cluster-config/staging/config.json':
      '{"cluster": {"owner": "foo.bar@example.com", "name": "staging", "address": "https://kubernetes.default.svc"}}',
  },
  '*.yaml': {
    'a_b.yaml': 'key: value\nn: 3\nlist: [a, b]\nd: 2020-01-01\nfloat: 1.0\n',
    'list.yaml': '- one: 1\n- two: {three: 4}\n',
  },
  'empty.yaml': { 'empty.yaml': '' },
  'text.yaml': { 'text.yaml': 'only text' },
  'bad.json': { 'bad.json': 'invalid json file {' },
  'badlist.yaml': { 'dir/badlist.yaml': '- text\n- a: b\n' },
  '{{name}}.yaml': {},
  'over.yaml': { 'x/over.yaml': 'path: mine\nvalues: {a: b}\n' },
};
const repos = {
  [`${REPO}@HEAD`]: { files: FILES, directories: DIRECTORIES },
  [`${REPO}@gone`]: { error: 'paths error' },
  'oci://registry.example.com/apps@1.0': { files: FILES, directories: DIRECTORIES },
};
const git = (spec: object): object => ({ git: { repoURL: REPO, revision: 'HEAD', ...spec } });
const oci = (spec: object): object => ({
  oci: { repoURL: 'oci://registry.example.com/apps', revision: '1.0', ...spec },
});
const gitScenarios = {
  ...both('git directories', [git({ directories: [{ path: '*' }] })], { repos }),
  ...both('git directories with a prefix', [git({ directories: [{ path: '*' }], pathParamPrefix: 'my' })], {
    repos,
  }),
  ...both(
    'git directories with excluded ones',
    [
      git({
        directories: [{ path: '*' }, { path: 'p1/*' }, { path: 'app2', exclude: true }, { path: 'p1/*/*' }],
      }),
    ],
    { repos },
  ),
  ...both(
    'git directories excluded before they are included',
    [git({ directories: [{ path: 'app*', exclude: true }, { path: '*' }] })],
    { repos },
  ),
  ...both(
    'git directories with double stars and an invalid pattern',
    [git({ directories: [{ path: '**' }] }), git({ directories: [{ path: '[' }] })],
    { repos },
  ),
  'git directories with values': generate(
    appSet({
      generators: [
        git({
          directories: [{ path: 'p1/*' }],
          values: { a: '{{path.basename}}', b: '{{path[0]}}', c: '{{ .path.basename }}' },
        }),
      ],
    }),
    { repos },
  ),
  // One broken value each: with more, the original reports any of them.
  ...both(
    'git directories with a value',
    [git({ directories: [{ path: 'p1/*' }], values: { b: '{{path[0]}}', c: 'x' } })],
    { repos },
  ),
  ...both(
    'git directories with a Go template as value',
    [git({ directories: [{ path: 'p1/*' }], values: { a: 'x', c: '{{ .path.basename }}' } })],
    { repos },
  ),
  ...both('git directories without a match', [git({ directories: [{ path: 'nope' }] })], { repos }),
  ...both(
    'git directories of a missing revision',
    [git({ revision: 'gone', directories: [{ path: '*' }] })],
    { repos },
  ),
  ...both('git files', [git({ files: [{ path: '**/config.json' }] })], { repos }),
  ...both('git files with a prefix', [git({ files: [{ path: '**/config.json' }], pathParamPrefix: 'my' })], {
    repos,
  }),
  ...both('git files in YAML', [git({ files: [{ path: '*.yaml' }] })], { repos }),
  ...both('git files that are empty', [git({ files: [{ path: 'empty.yaml' }] })], { repos }),
  ...both('git files with only a text', [git({ files: [{ path: 'text.yaml' }] })], { repos }),
  ...both('git files that are invalid', [git({ files: [{ path: 'bad.json' }] })], { repos }),
  ...both('git files with a list of texts', [git({ files: [{ path: 'badlist.yaml' }] })], { repos }),
  ...both(
    'git files with excluded ones',
    [git({ files: [{ path: '**/config.json' }, { path: '*.yaml', exclude: true }, { path: '*.yaml' }] })],
    { repos },
  ),
  ...both(
    'git files with parameters called path and values',
    [git({ files: [{ path: 'over.yaml' }], values: { c: 'd' } })],
    { repos },
  ),
  ...both(
    'git files with values',
    [
      git({
        files: [{ path: '**/config.json' }],
        values: { a: '{{cluster.name}}{{ .cluster.name }}', c: 'x' },
      }),
    ],
    { repos },
  ),
  ...both(
    'git files of a missing repository',
    [{ git: { repoURL: 'https://git.example.com/none.git', revision: 'x', files: [{ path: 'a' }] } }],
    { repos },
  ),
  ...both('git without directories or files', [git({})], { repos }),
  ...both(
    'git with directories and files',
    [git({ directories: [{ path: '*' }], files: [{ path: '*.yaml' }] })],
    { repos },
  ),
  ...both('oci directories', [oci({ directories: [{ path: 'p1/*' }], values: { x: 'y' } })], { repos }),
  ...both('oci files', [oci({ files: [{ path: '*.yaml' }], requeueAfterSeconds: 12 })], { repos }),
  ...both('oci without directories or files', [oci({})], { repos }),
  ...both('git with a refresh', [git({ directories: [{ path: 'app1' }] })], {
    repos,
    metadata: { annotations: { 'argocd.argoproj.io/application-set-refresh': 'true' } },
    options: { submodules: true, newGitFileGlobbing: true },
  }),
  ...both('git files with the new globs', [git({ files: [{ path: 'empty.yaml' }] })], {
    repos,
    options: { newGitFileGlobbing: true },
  }),
  ...both('git in a missing project', [git({ directories: [{ path: 'app1' }] })], {
    repos,
    spec: { template: template('x', { project: 'nope' }) },
  }),
  ...both('git in a templated project', [git({ directories: [{ path: 'app1' }] })], {
    repos,
    spec: { template: template('x', { project: '{{ .path.basename }}{{path.basename}}' }) },
  }),
  ...both('git in a project with signature keys', [git({ directories: [{ path: 'app1' }] })], {
    repos,
    objects: [project('signed', { signatureKeys: [{ keyID: '4AEE18F83AFDEB23' }] })],
    spec: { template: template('x', { project: 'signed' }) },
  }),
  ...both('git in a project with source integrity', [git({ directories: [{ path: 'app1' }] })], {
    repos,
    objects: [
      project('strict', {
        sourceIntegrity: {
          git: { policies: [{ repos: [{ url: '*' }], gpg: { mode: 'strict', keys: ['4AEE18F83AFDEB23'] } }] },
        },
      }),
    ],
    spec: { template: template('x', { project: 'strict' }) },
  }),
};

// ---------------------------------------------------------------------------------------------------------------

const duck = (name: string, status?: object): KubernetesObject => ({
  apiVersion: 'mallard.io/v1',
  kind: 'Duck',
  metadata: { name, namespace: 'argocd', labels: { duck: 'all-species' } },
  ...(status && { status }),
});
const listKinds = { 'mallard.io/v1/ducks': 'DuckList' };
const DUCK_CONFIG = configMap('my-configmap', {
  apiVersion: 'mallard.io/v1',
  kind: 'ducks',
  statusListKey: 'decisions',
  matchKey: 'clusterName',
});
const DECISIONS = duck('quak', {
  decisions: [
    { clusterName: 'staging-01', region: 'west', n: 3, f: 1.5, nested: { a: [1, 'b'] } },
    { clusterName: 'production_01/west' },
    { clusterName: 'unknown' },
    { other: 'x' },
  ],
});
const decisionWorld = { objects: [...CLUSTERS, DUCK_CONFIG, DECISIONS], listKinds };
const decision = (spec: object): object => ({
  clusterDecisionResource: { configMapRef: 'my-configmap', ...spec },
});
const decisionScenarios = {
  ...both('decision resource by name', [decision({ name: 'quak' })], decisionWorld),
  ...both(
    'decision resource by label',
    [
      decision({
        labelSelector: { matchLabels: { duck: 'all-species' } },
        values: { foo: 'bar', x: '{{name}}' },
      }),
    ],
    {
      ...decisionWorld,
      objects: [...decisionWorld.objects, duck('quak2', { decisions: [{ clusterName: 'staging-01' }] })],
    },
  ),
  ...both(
    'decision resource by expression',
    [
      decision({
        labelSelector: { matchExpressions: [{ key: 'duck', operator: 'In', values: ['all-species', 'x'] }] },
      }),
    ],
    decisionWorld,
  ),
  ...both(
    'decision resource by name and label',
    [decision({ name: 'quak', labelSelector: { matchLabels: { duck: 'x' } } })],
    decisionWorld,
  ),
  ...both('decision resource without name and label', [decision({})], decisionWorld),
  ...both(
    'decision resource without a match',
    [decision({ labelSelector: { matchLabels: { duck: 'none' } } })],
    decisionWorld,
  ),
  ...both(
    'decision resource without a config map',
    [decision({ name: 'quak', configMapRef: 'nope' })],
    decisionWorld,
  ),
  ...both('decision resource with an invalid config map', [decision({ name: 'quak' })], {
    ...decisionWorld,
    objects: [...CLUSTERS, DECISIONS, configMap('my-configmap', { apiVersion: 'mallard.io/v1', kind: '' })],
  }),
  ...both('decision resource without a match key', [decision({ name: 'quak' })], {
    ...decisionWorld,
    objects: [
      ...CLUSTERS,
      DECISIONS,
      configMap('my-configmap', { apiVersion: 'mallard.io/v1', kind: 'ducks', statusListKey: 'decisions' }),
    ],
  }),
  ...both('decision resource without a status', [decision({ name: 'quak' })], {
    ...decisionWorld,
    objects: [...CLUSTERS, DUCK_CONFIG, duck('quak')],
  }),
  ...both('decision resource with an empty status', [decision({ name: 'quak' })], {
    ...decisionWorld,
    objects: [...CLUSTERS, DUCK_CONFIG, duck('quak', { decisions: [] })],
  }),
};

// ---------------------------------------------------------------------------------------------------------------

const list = (...elements: object[]): object => ({ list: { elements } });
const matrix = (...generators: object[]): object => ({ matrix: { generators } });
const merge = (mergeKeys: string[], ...generators: object[]): object => ({
  merge: { mergeKeys, generators },
});

const combined = {
  ...both(
    'matrix',
    [matrix(git({ directories: [{ path: 'app*' }] }), list({ cluster: 'Cluster', url: 'Url' }))],
    {
      repos,
    },
  ),
  ...both('matrix of two lists', [
    matrix(list({ a: '1' }, { a: '2' }), list({ b: '1' }, { b: '2', values: { x: 'y' } })),
  ]),
  ...both('matrix with the same key', [matrix(list({ a: '1' }), list({ a: '2' }))]),
  ...both('matrix with the same key and value', [matrix(list({ a: '1', b: '3' }), list({ a: '1', c: '4' }))]),
  ...both('matrix with values on both sides', [
    matrix(list({ values: { a: '1', c: '3' } }), list({ values: { b: '2' } })),
  ]),
  ...both('matrix with one generator', [matrix(list({ a: '1' }))]),
  ...both('matrix with three generators', [matrix(list({ a: '1' }), list({ b: '1' }), list({ c: '1' }))]),
  ...both('matrix with an empty generator', [matrix({}, list({ b: '1' }))]),
  ...both('matrix with two kinds in one generator', [
    matrix({ ...list({ a: '1' }), clusters: {} }, list({ b: '1' })),
  ]),
  ...both('matrix with a failing child', [matrix(list({ a: '1' }), git({}))], { repos }),
  ...both('matrix in a matrix', [
    matrix(matrix(list({ a: '1' }, { a: '2' }), list({ b: '1' })), list({ c: '{{a}}' })),
  ]),
  ...both('merge in a matrix', [
    matrix(merge(['a'], list({ a: '1', b: '2' }), list({ a: '1', b: '3' })), list({ c: '4' })),
  ]),
  ...both('matrix in a matrix in a matrix', [
    matrix(matrix(matrix(list({ a: '1' }), list({ b: '1' })), list({ c: '1' })), list({ d: '1' })),
  ]),
  'matrix with interpolation': generate(
    appSet({
      generators: [
        matrix(git({ files: [{ path: '**/config.json' }] }), {
          clusters: {
            selector: { matchLabels: { environment: '{{cluster.name}}' } },
            values: { from: '{{path}}' },
          },
        }),
      ],
      template: template('{{path.basename}}-{{nameNormalized}}'),
    }),
    { repos, objects: CLUSTERS },
  ),
  'matrix with interpolation of Go templates': generate(
    appSet({
      generators: [
        matrix(git({ files: [{ path: '**/config.json' }] }), {
          clusters: {
            selector: { matchLabels: { environment: '{{.cluster.name}}' } },
            values: { from: '{{.path.path}}' },
          },
        }),
      ],
      goTemplate: true,
      goTemplateOptions: ['missingkey=error'],
      template: template('{{.path.basename}}-{{.nameNormalized}}'),
    }),
    { repos, objects: CLUSTERS },
  ),
  'matrix with a list from the first generator': generate(
    appSet({
      generators: [
        matrix(git({ files: [{ path: '**/config.json' }] }), {
          list: {
            elements: [],
            elementsYaml: '{{ .cluster.list | default (list (dict "a" "b")) | toJson }}',
          },
        }),
      ],
      goTemplate: true,
    }),
    { repos },
  ),
  'matrix with interpolated git generators': generate(
    appSet({
      generators: [
        matrix(list({ repo: REPO, rev: 'HEAD', dir: 'p1' }, { repo: REPO, rev: 'gone', dir: 'p1' }), {
          git: { repoURL: '{{repo}}', revision: '{{rev}}', directories: [{ path: '{{dir}}/*' }] },
        }),
        matrix(list({ repo: REPO, rev: 'HEAD', dir: 'p1' }), {
          git: { repoURL: '{{repo}}', revision: '{{rev}}', directories: [{ path: '{{dir}}/*' }] },
        }),
      ],
    }),
    { repos },
  ),
  'matrix of matrices with interpolation in the second': generate(
    appSet({
      generators: [
        matrix(list({ a: 'x', b: 'y' }), matrix(list({ c: '{{a}}' }), list({ d: '{{b}}-{{c}}' }))),
        matrix(
          list({ a: 'x', b: 'y' }),
          merge(['c'], list({ c: '{{a}}', e: '1' }), list({ c: 'x', e: '{{b}}' })),
        ),
      ],
    }),
  ),
  ...both('selectors in a matrix', [
    matrix(
      { ...list({ a: '1' }, { a: '2' }), selector: { matchLabels: { a: '2' } } },
      {
        ...matrix(
          { ...list({ b: '1' }, { b: '2' }), selector: { matchLabels: { b: '1' } } },
          list({ c: '3' }, { c: '4' }),
        ),
        selector: { matchLabels: { c: '4' } },
      },
    ),
  ]),
  ...both('merge', [
    merge(
      ['a'],
      list({ a: '1', b: '2', c: '3' }, { a: '2', b: '2' }),
      list({ a: '1', b: 'new' }, { a: '3', b: '1' }),
    ),
  ]),
  ...both('merge with two keys and three generators', [
    merge(
      ['a', 'b'],
      list({ a: '1', b: '1' }, { a: '1', b: '2' }),
      list({ a: '1', b: '1', c: 'x', n: 5 }),
      list({ a: '1', b: '1', c: 'y' }, { a: '1', b: '2', d: 'z' }),
    ),
  ]),
  ...both('merge with one generator', [merge(['a'], list({ a: '1' }))]),
  ...both('merge without keys', [merge([], list({ a: '1' }), list({ a: '1' }))]),
  ...both('merge with a missing key', [merge(['b'], list({ a: '1' }), list({ a: '1' }))]),
  ...both('merge with a key that is not unique', [
    merge(['a'], list({ a: '1', b: '1' }, { a: '1', b: '2' }), list({ a: '1' })),
  ]),
  ...both('merge with nested keys', [
    merge(
      ['values.a'],
      list({ values: { a: '1', b: '2' }, x: '1' }),
      list({ values: { a: '1', b: '3', c: '4' } }),
    ),
    merge(['x'], list({ values: { a: '1', b: '2' }, x: '1' }), list({ x: '1', values: { b: '3', c: '4' } })),
  ]),
  ...both('merge with a failing child', [merge(['a'], list({ a: '1' }), git({}))], { repos }),
  ...both('merge with an empty child', [merge(['a'], {}, list({ a: '1' }))]),
  ...both('merge with a merge that has a key more often than once', [
    merge(['a', 'a'], list({ a: '1' }), merge(['a'], list({ a: '1', c: '2' }), list({ a: '1', c: '3' }))),
  ]),
  ...both('merge with a matrix', [
    merge(['a'], matrix(list({ a: '1' }, { a: '2' }), list({ b: '1' })), list({ a: '2', b: '5' })),
  ]),
  // With Go templates the original panics, because the list has `values` of another Go type.
  'merge with clusters': generate(
    appSet({
      generators: [
        merge(
          ['server'],
          { clusters: { values: { redis: 'false' } } },
          { clusters: { selector: { matchLabels: { org: 'bar' } }, values: { redis: 'true' } } },
          list({ server: 'https://staging-01.example.com', 'values.redis': 'maybe', values: { extra: 'x' } }),
        ),
      ],
    }),
    { objects: CLUSTERS },
  ),
  ...both('invalid nested matrix', [matrix(list({ a: '1' }), { matrix: { generators: 'text' } })]),
  ...both('invalid nested merge', [matrix(list({ a: '1' }), { merge: { mergeKeys: 'text' } })]),
  ...both('invalid nested matrix in a merge', [
    merge(['a'], list({ a: '1' }), { matrix: { generators: [{ list: 3 }, {}] } }),
  ]),
  ...both('invalid nested merge in a merge', [
    merge(['a'], list({ a: '1' }), { merge: { generators: [{ list: 3 }] } }),
  ]),
  ...both(
    'requeue of nested generators',
    [
      matrix({ ...git({ requeueAfterSeconds: 77, directories: [] }) }, list({ a: '1' })),
      matrix(matrix(list({ a: '1' }), { list: { elements: [], requeueAfterSeconds: 5 } }), list({ a: '1' })),
    ],
    { repos },
  ),
};

// ---------------------------------------------------------------------------------------------------------------

const overriding = {
  'templates of generators': generate(
    appSet({
      generators: [
        {
          list: {
            elements: [{ a: '1' }],
            template: {
              metadata: { labels: { own: '{{a}}', both: 'generator' }, finalizers: ['x/y'] },
              spec: {
                project: 'other',
                source: { repoURL: '', path: 'own-path' },
                destination: { namespace: 'own' },
              },
            },
          },
        },
        matrix(
          { list: { elements: [{ a: '2' }], template: { metadata: { name: 'ignored' }, spec: {} } } },
          list({ b: '3' }),
        ),
        {
          matrix: {
            generators: [list({ a: '4' }), list({ b: '5' })],
            template: {
              metadata: { name: 'matrix-{{a}}' },
              spec: { syncPolicy: { automated: { prune: true } } },
            },
          },
        },
      ],
      template: template(
        'app-{{a}}',
        { syncPolicy: { automated: {}, syncOptions: ['A=b'] } },
        { labels: { both: 'template', more: 'x' }, annotations: { n: '{{a}}' } },
      ),
    }),
    { objects: [project('other')] },
  ),
  'two kinds in one generator': generate(
    appSet({
      generators: [
        { ...list({ name: 'x', server: 'y' }), clusters: {}, selector: { matchLabels: { name: 'x' } } },
      ],
      template: template('{{name}}'),
    }),
    { objects: CLUSTERS },
  ),
  'generators without content': generate(appSet({ generators: [{}, list({ a: '1' })] })),
  'no generators': generate(appSet({ generators: [] })),
  'one generator fails': generate(
    appSet({ generators: [git({}), list({ a: '1' }), git({ revision: 'gone', files: [{ path: 'x' }] })] }),
    { repos },
  ),
  'names that are missing or not unique': generate(
    appSet({
      generators: [list({ a: 'x' }, { a: '' }, { a: 'x' }, { a: 'y' })],
      template: template('{{a}}'),
    }),
  ),
  'unknown projects and clusters': generate(
    appSet({
      generators: [
        list(
          { n: 'a', p: 'nope', c: '', s: 'https://kubernetes.default.svc' },
          { n: 'b', p: 'default', c: 'in-cluster', s: 'https://kubernetes.default.svc' },
          { n: 'c', p: 'default', c: '', s: '' },
          { n: 'd', p: 'default', c: 'nope', s: '' },
          { n: 'e', p: 'default', c: 'in-cluster', s: '' },
          { n: 'f', p: 'default', c: 'staging-01', s: '' },
        ),
      ],
      template: template('{{n}}', { project: '{{p}}', destination: { name: '{{c}}', server: '{{s}}' } }),
    }),
    { objects: CLUSTERS },
  ),
};

compareScenarios('generators', {
  ...clusterScenarios,
  ...listScenarios,
  ...gitScenarios,
  ...decisionScenarios,
  ...combined,
  ...overriding,
});
