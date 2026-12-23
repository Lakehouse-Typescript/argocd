/** Templates, slugs and the reading of ApplicationSets, compared with the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, ApplicationSet, ApplicationSetGenerator } from '../../src/api/types.ts';
import { describeInvalidGenerators } from '../../src/applicationset/application-set.ts';
import { Renderer, renderApplication, renderGenerator } from '../../src/applicationset/render.ts';
import { decode, encode } from '../../src/applicationset/schema.ts';
import { branchSlug } from '../../src/applicationset/slug.ts';
import type { JsonObject } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { Random, SEED } from '../support/conformance.ts';
import { appSet, askOriginal, template } from './scenarios.ts';

/** Asks both sides, and expects the same answers and errors. */
function compare<P>(name: string, op: string, inputs: readonly P[], ours: (input: P) => unknown): void {
  test(name, () => {
    const answers = askOriginal(
      name.replaceAll(' ', '-'),
      inputs.map((p) => ({ op, p })),
    );
    for (const [index, input] of inputs.entries()) {
      const { result, error } = answers[index] ?? {};
      const expected = error === undefined ? { result: withLists(result) } : { error };
      let actual: { result?: unknown; error?: string };
      try {
        actual = { result: withLists(ours(input)) };
      } catch (error) {
        actual = { error: (error as Error).message };
      }
      assert.deepEqual(actual, expected, JSON.stringify(input));
    }
  });
}

const LISTS = new Set(['generators', 'mergeKeys', 'targetRevisions', 'elements']);

/** Go writes some empty lists as `null`, we write them as `[]`. */
const withLists = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null), (key, item) => (item === null && LISTS.has(key) ? [] : item));

interface Rendering {
  params: JsonObject;
  goTemplate: boolean;
  options?: string[];
}
const rendererOf = ({ params, goTemplate, options }: Rendering): Renderer =>
  new Renderer(params, { goTemplate, ...(options && { goTemplateOptions: options }) });

// ---------------------------------------------------------------------------------------------------------------

/** From TestRenderTemplateParams, and a few more. */
const PLACEHOLDERS: [text: string, params: JsonObject][] = [
  ['{{one}}', { one: 'two' }],
  ['{{ one }}', { one: 'two' }],
  ['}} {{', { one: 'two' }],
  ['{{ }}', { one: '{{ }}' }],
  ['{{ }}', { ' ': 'two', '': 'three' }],
  ['{{one}}', { '{{one}}': '{{one}}' }],
  ['{{one}}', { '{{one}}': '{{two}}' }],
  ['{{ONE}}', { '{{one}}': 'two' }],
  ['{{one}}{{one}}', { one: 'two' }],
  ['{{one}}{{three}}', { one: 'two', three: 'four' }],
  ['{{one}} {{three}}', { one: '"hello" world', three: 'four' }],
  ['{{properly.closed}} {{improperly.closed}', { a: 'b' }],
  ['{{one}} {{two', { one: 'x' }],
  ['a\n{{one}}\n{{', { one: 'x' }],
  ['{{\none}}', { one: 'x' }],
  ['{{one}}\n{{\none}}', { one: 'x' }],
  ['{{{one}}}', { one: 'x', '{one': 'y' }],
  ['{{ä }} {{\u00a0one\u2003}}', { ä: 'ü', one: '1' }],
  ['{{}}{{one}}', { one: 'x' }],
  ['}}{{one}}{{', { one: 'x' }],
  ['{{toString}}{{__proto__}}{{constructor}}', { one: 'x' }],
];

/** From TestRenderTemplateParamsGoTemplate, and a few more. */
const IMAGE = { replicas: 3, image: { name: 'busybox', version: 'latest' } };
const HPA = (enabled: boolean) => ({ replicas: 3, hpa: { enabled, minReplicas: 1, maxReplicas: 5 } });
const GO_TEMPLATES: [text: string, params: JsonObject, ...options: string[]][] = [
  ['{{ .one }}', { one: 'two' }],
  ['{{ .one }}', { one: '{{one}}' }],
  ['{{.one}}{{.three}}', { one: 'two', three: 'four' }],
  ['{{.one}} {{.three}}', { one: '"hello" world', three: 'four' }],
  ['{{ .image.name }}:{{ .image.version }}', IMAGE],
  ['{{ if .hpa.enabled }}{{ .hpa.maxReplicas }}{{ else }}{{ .replicas }}{{ end }}', HPA(true)],
  ['{{ if .hpa.enabled }}{{ .hpa.maxReplicas }}{{ else }}{{ .replicas }}{{ end }}', HPA(false)],
  [
    '{{ range .volumes }}[{{ .name }}]{{ end }}',
    { volumes: [{ name: 'one', emptyDir: {} }, { name: 'two' }] },
  ],
  [
    '{{ index .admin "admin-ca" }}, \\\\ "Hello world", {{ index .admin "admin-jks" }}',
    { admin: { 'admin-ca': 'value "admin" ca with \\', 'admin-jks': 'value admin jks' } },
  ],
  ['{{.quote}}', { quote: '"' }],
  ['{{functiondoesnotexist}}', { data: 'a data string' }],
  ['{{.data.test}}', { data: 'a data string' }],
  ['--> {{.doesnotexist}} <--', { unused: 'x' }],
  ['--> {{.doesnotexist}} <--', { unused: 'x' }, 'missingkey=error'],
  ['--> {{.doesnotexist}} <--', { unused: 'x' }, 'missingkey=zero'],
  ['{{ toYaml . | indent 2 }}', { foo: { bar: { bool: true, number: 2, str: 'Hello world' } } }],
  ['{{ get (fromYaml .value) "hello" }}', { value: 'hello: world' }],
  ['{{ get (fromYaml .value) "hello" }}', { value: 'non\n compliant\n yaml' }],
  ['{{ fromYamlArray .value | last }}', { value: '- hello world\n- bonjour tout le monde' }],
  ['{{ fromYamlArray .value | last }}', { value: 'non\n compliant\n yaml' }],
  ['{{ tpl "{{.value}}" . }}', { value: 'hello world' }],
  ['{{ tpl "{{.DoesNotExist}}" . }}', { value: 'hello world' }, 'missingkey=error'],
  ['{{ tpl "{{.DoesNotExist}}" . }}', { value: 'hello world' }, 'missingkey=default'],
  ['{{ tpl .self . }}', { self: '{{ tpl .self . }}' }],
  ['{{ tpl "{{ .foo }}" . }}-{{ tpl "{{ .bar }}" . }}', { foo: 'foo', bar: 'bar' }],
  ['{{ .a.b.c }}', { a: { b: {} } }, 'missingkey=error'],
  ['{{ normalize .a }} {{ slugify .a }} {{ slugify 10 true .a }}', { a: 'Feat/An_Example+of a-branch' }],
  ['{{ env "HOME" }}', { a: 'b' }],
  ['{{ .n }} {{ .f }} {{ .big }} {{ .l }}', { n: 3, f: 1.5, big: 123456789012, l: [1, 'a', null] }],
];

compare(
  'rendered texts',
  'replace',
  [
    ...PLACEHOLDERS.map(([text, params]) => ({ text, params, goTemplate: false })),
    ...GO_TEMPLATES.map(([text, params, ...options]) => ({ text, params, goTemplate: true, options })),
  ],
  (input) => rendererOf(input).text(input.text),
);

// ---------------------------------------------------------------------------------------------------------------

const applicationWith = (metadata: object, spec: object = {}): JsonObject => ({
  metadata,
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/apps.git' },
    destination: {},
    ...spec,
  },
});
const helm = (valuesObject: unknown): object => ({
  source: {
    repoURL: '{{ .test }}',
    helm: { valuesObject, parameters: [{ name: '{{ .test }}' }], values: 'a: {{ .test }}' },
  },
});

compare(
  'rendered Applications',
  'render',
  [
    ...[undefined, ['existing-finalizer'], [], ['resources-finalizer.argocd.argoproj.io/background']].flatMap(
      (finalizers) =>
        [undefined, {}, { preserveResourcesOnDeletion: true }].map((syncPolicy) => ({
          template: applicationWith({ ...(finalizers && { finalizers }) }),
          syncPolicy,
          params: { one: 'two' },
          goTemplate: true,
        })),
    ),
    ...[true, false].flatMap((goTemplate) => [
      {
        template: applicationWith({
          name: 'x',
          annotations: { 'annotation-{{key}}': 'annotation-{{value}}', other: '{{key}}' },
          labels: { a: '{{value}}' },
        }),
        params: { key: 'some-key', value: 'some-value' },
        goTemplate,
      },
      { template: applicationWith({ name: '{{ .test }}' }), params: {}, goTemplate },
      {
        template: applicationWith(
          { name: 'x' },
          helm({
            some: { string: '{{ .test }}', '{{ .test }}': 1 },
            list: ['{{ .test }}', null, 1e21, 5],
            none: null,
          }),
        ),
        params: { test: 'Hello world' },
        goTemplate,
      },
      { template: applicationWith({ name: 'x' }, helm({ a: '{{' })), params: { test: 'x' }, goTemplate },
      { template: applicationWith({ name: '{{' }), params: { test: 'x' }, goTemplate },
      {
        template: {
          ...applicationWith({ name: 'x', creationTimestamp: '2024-01-01T00:00:00Z', uid: 'd546da12' }),
          operation: { sync: { revision: '{{ test }}' } },
        },
        params: { test: 'x' },
        goTemplate,
      },
    ]),
  ],
  ({
    template: raw,
    syncPolicy,
    ...rendering
  }: Rendering & { template: JsonObject; syncPolicy?: object | undefined }) =>
    encode(
      renderApplication(decode(raw, 'Application'), syncPolicy, rendererOf(rendering)) as Application,
      'Application',
    ),
);

// ---------------------------------------------------------------------------------------------------------------

/** From TestRenderGeneratorParams_ValuesInterpolation, and a few more. */
const clusters = (values: Record<string, string>): object => ({ clusters: { values } });
const PATH = { path: { basename: 'guestbook' } };
const STRICT = ['missingkey=error'];
const NESTED = {
  matrix: {
    generators: [
      { clusters: { values: { a: '{{ .x }}' } } },
      { list: { elements: [{ a: '{{ .path.basename }}' }] } },
    ],
  },
};
const INTERPOLATED: [generator: object, params: JsonObject, ...options: string[]][] = [
  [clusters({ env: '{{.path.basename}}' }), PATH, ...STRICT],
  [
    { git: { repoURL: 'https://git.example.com', values: { b: '{{.path.basename}}' } } },
    { some: 'value' },
    ...STRICT,
  ],
  [clusters({ env: '{{.path.basename}}', clusterName: '{{.name}}' }), PATH, ...STRICT],
  [clusters({ env: '{{.path.basename}}', clusterName: '{{.name}}' }), PATH],
  [clusters({ static: 'some-hardcoded-value' }), PATH],
  [clusters({ bad: '{{.path.basename' }), PATH, ...STRICT],
  [clusters({ bad: '{{mustFromJson "not-valid-json"}}' }), PATH, ...STRICT],
  [clusters({ a: '{{path.basename}}', b: 'x' }), { 'path.basename': 'guestbook' }],
  [clusters({ a: '{{ .path.basename.x }}' }), PATH],
  [
    {
      plugin: {
        configMapRef: { name: 'cm-plugin' },
        input: { parameters: { branch: '{{.branch}}', n: 5, repo: 'x', l: ['{{.branch}}'] } },
      },
    },
    { branch: 'master' },
  ],
  [NESTED, PATH],
  [NESTED, PATH, ...STRICT],
  [
    {
      matrix: { generators: [{ matrix: NESTED.matrix }, { merge: { mergeKeys: ['{{ .path.basename }}'] } }] },
    },
    PATH,
  ],
  [{ merge: { mergeKeys: ['{{ .path.basename }}'], generators: [{ matrix: { x: '{{ .a.b.c }}' } }] } }, PATH],
  [{ list: { elements: [{ a: '{{ .nope.x }}' }] } }, PATH, ...STRICT],
  [
    {
      list: {
        elementsYaml: '{{ .path | toJson }}',
        template: { metadata: { name: '{{ .path.basename }}' }, spec: {} },
      },
      selector: { matchLabels: { a: '{{ .path.basename }}' } },
    },
    PATH,
  ],
  [
    {
      pullRequest: {
        requeueAfterSeconds: 5,
        github: { owner: '{{.path.basename}}', repo: 'x', labels: ['{{ .path.basename }}'] },
        filters: [{ branchMatch: '{{ .path.basename }}' }],
        values: { a: '{{ .number }}' },
      },
    },
    PATH,
  ],
];
compare(
  'rendered generators',
  'renderGenerator',
  INTERPOLATED.flatMap(([generator, params, ...options]) =>
    [true, false].map((goTemplate) => ({ generator, params, goTemplate, options })),
  ),
  ({ generator, ...rendering }: Rendering & { generator: object }) => {
    const { spec } = decode({ spec: { generators: [generator] } }, 'ApplicationSet');
    const [first = {}] = spec.generators ?? [];
    const rendered: ApplicationSetGenerator = renderGenerator(first, rendererOf(rendering));
    return encode({ metadata: {}, spec: { ...spec, generators: [rendered] } }, 'ApplicationSet');
  },
);

// ---------------------------------------------------------------------------------------------------------------

const LONG =
  'feat/a_really+long_pull_request_name_to_test_argo_slugification_and_branch_name_shortening_feature';
const random = new Random(SEED);
const ALPHABET = [
  ...'aZ09_-/+.&@#! ',
  'é',
  'ß',
  '中',
  'Ж',
  '😀',
  '\u00a0',
  "'",
  '"',
  '“',
  '–',
  '©',
  'ﬁ',
  '\u0301',
];
compare(
  'slugs of branches',
  'slug',
  [
    LONG,
    'feat/areallylongpullrequestnametotestargoslugificationandbranchnameshorteningfeature',
    'main',
    '',
    '---',
    'Feature/ABC-123_über.größe & more',
    'renovate/npm-@types/node-20.x',
    ...Array.from({ length: 300 }, () =>
      Array.from({ length: random.int(70) }, () => random.pick(ALPHABET)).join(''),
    ),
  ],
  branchSlug,
);

// ---------------------------------------------------------------------------------------------------------------

const applied = (configuration: unknown): object => ({
  annotations: {
    'kubectl.kubernetes.io/last-applied-configuration':
      typeof configuration === 'string' ? configuration : JSON.stringify(configuration),
  },
});
const generators = (...given: object[]) => ({ spec: { generators: given } });
compare(
  'invalid generators',
  'invalidGenerators',
  [
    appSet({ generators: [{ list: {} }, {}, { git: {} }] }),
    appSet({ generators: [{ list: {} }, { clusters: {} }, { git: {} }] }),
    appSet(
      { generators: [{ list: {} }, {}, {}] },
      applied(generators({ list: {} }, { bbb: {} }, { aaa: {} })),
    ),
    appSet({ generators: [{}] }, applied({})),
    appSet({ generators: [{}] }, applied({ spec: {} })),
    appSet({ generators: [{}] }, applied({ spec: { generators: [] } })),
    appSet({ generators: [{}] }, applied({ spec: 5 })),
    appSet({ generators: [{}] }, applied({ spec: { generators: {} } })),
    appSet({ generators: [{}] }, applied({ spec: { generators: [5, { a: 1 }] } })),
    appSet({ generators: [{}] }, applied({ spec: { generators: [{}] } })),
    appSet({ generators: [{}] }, applied('no JSON')),
    appSet({ generators: [{}] }, applied(generators({ list: {} }))),
    appSet(
      { generators: [{ selector: { matchLabels: { a: 'b' } } }] },
      applied(generators({ selector: {}, x: {} })),
    ),
    appSet({ generators: [] }),
    appSet({}),
  ],
  (set) => {
    const problem = describeInvalidGenerators(decode(set, 'ApplicationSet'), silentLogger);
    if (problem !== undefined) throw new Error(problem);
    return undefined;
  },
);

// ---------------------------------------------------------------------------------------------------------------

/** ApplicationSets in which one value has been replaced by another one. */
function* damaged(): Generator<JsonObject> {
  const complete = appSet({
    goTemplate: true,
    goTemplateOptions: ['a'],
    generators: [
      {
        list: { elements: [{ a: 1 }], requeueAfterSeconds: 3, template: template('x') },
        selector: {
          matchLabels: { a: 'b' },
          matchExpressions: [{ key: 'a', operator: 'In', values: ['b'] }],
        },
      },
      {
        matrix: {
          generators: [
            { git: { repoURL: 'x', directories: [{ path: 'x', exclude: true }] } },
            { merge: { mergeKeys: ['x'] } },
          ],
        },
      },
      {
        pullRequest: {
          github: { owner: 'x', repo: 'y', tokenRef: { secretName: 'a', key: 'b' } },
          filters: [{ branchMatch: 'x' }],
        },
      },
      {
        scmProvider: {
          gitlab: { group: 'x', allBranches: true, includeSubgroups: false },
          cloneProtocol: 'ssh',
        },
      },
    ],
    template: template(
      'x',
      {
        syncPolicy: {
          automated: { prune: true },
          retry: { limit: 5, backoff: { factor: 2, duration: '5s' } },
          managedNamespaceMetadata: { labels: { a: 'b' } },
        },
        ignoreDifferences: [{ kind: 'x', jsonPointers: ['/x'] }],
        revisionHistoryLimit: 3,
        sources: [
          {
            repoURL: 'x',
            plugin: {
              env: [{ name: 'a', value: 'b' }],
              parameters: [{ name: 'x', array: [], map: {}, string: '' }],
            },
          },
        ],
      },
      { labels: { a: 'b' }, annotations: {} },
    ),
    strategy: {
      type: 'RollingSync',
      deletionOrder: 'Reverse',
      rollingSync: {
        steps: [
          { matchExpressions: [{ key: 'a', operator: 'In', values: ['b'] }], maxUpdate: '50%' },
          { maxUpdate: 0 },
        ],
      },
    },
    preservedFields: { annotations: ['x'] },
    syncPolicy: { applicationsSync: 'sync', preserveResourcesOnDeletion: false },
    ignoreApplicationDifferences: [{ name: 'x', jsonPointers: ['/a'] }],
  });
  const withStatus: JsonObject = {
    ...complete,
    status: {
      conditions: [
        { type: 'x', status: 'True', message: 'm', reason: 'r', lastTransitionTime: '2024-01-01T00:00:00Z' },
      ],
      applicationStatus: [
        {
          application: 'a',
          lastTransitionTime: '2024-01-01T01:00:00+01:00',
          message: '',
          status: 'Healthy',
          step: '1',
          targetRevisions: null,
        },
      ],
      resources: [{ group: 'x', health: { status: 'Healthy' }, syncWave: 5, hook: false }],
      resourcesCount: 1,
    },
  };
  yield withStatus;
  const paths: string[][] = [];
  const visit = (value: unknown, path: string[]): void => {
    if (path.length > 0) paths.push(path);
    if (typeof value === 'object' && value !== null)
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
  };
  visit(withStatus, []);
  const others = [
    'text',
    '',
    5,
    1.5,
    true,
    null,
    [],
    {},
    ['x', null],
    { x: 'y' },
    [{}],
    '2024-02-30T00:00:00Z',
    0,
    false,
  ];
  for (const path of paths)
    for (const other of [random.pick(others), random.pick(others), random.pick(others)]) {
      const copy = structuredClone(withStatus);
      const last = path.at(-1) ?? '';
      // The original takes `null` for an empty value here, but the API server does not store it.
      if (other === null && /^(array|map)$/.test(last)) continue;
      const parent = path.slice(0, -1).reduce((value, key) => value[key] as JsonObject, copy);
      parent[last] = other;
      yield copy;
    }
}
compare('decoded ApplicationSets', 'decode', [...damaged()], (value) =>
  encode(decode(value, 'ApplicationSet') as ApplicationSet, 'ApplicationSet'),
);
