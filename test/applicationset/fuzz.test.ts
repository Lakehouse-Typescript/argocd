/**
 * Random ApplicationSets, compared with the original. `SEED=<n>` asks the original about other ones than the recorded:
 *
 *     for seed in $(seq 1 20); do SEED=$seed node --test test/applicationset/fuzz.test.ts; done
 */
import { Random, SEED } from '../support/conformance.ts';
import { appSet, cluster, compareScenarios, generate, project } from './scenarios.ts';
import type { WorldInput } from './world.ts';

const REPO = 'https://git.example.com/apps.git';
const WORLD: Omit<WorldInput, 'steps'> = {
  objects: [
    project('other'),
    cluster('staging', 'https://staging.example.com', {
      labels: { env: 'a', org: 'x' },
      annotations: { note: 'n' },
    }),
    cluster('prod', 'https://prod.example.com', { labels: { env: 'b' }, project: 'other' }),
  ],
  repos: {
    [`${REPO}@HEAD`]: {
      files: {
        '**/config.json': {
          'a/config.json': '{"a": "1", "env": "a", "nested": {"b": "2", "list": ["x", {"y": 1}]}, "n": 3}',
          'b/config.json': '{"a": "2", "env": "b", "nested": {"b": "3"}, "t": true}',
        },
        '*.yaml': { 'list.yaml': '- a: "1"\n  b: "x"\n- a: "2"\n  c: {d: e}\n' },
      },
      directories: ['a', 'b', 'a/x', 'b/y', 'c_d'],
    },
  },
};

const KEYS = ['a', 'b', 'c', 'env'];
const TEXTS = ['1', '2', 'a', 'b', 'staging', ''];

class Generators {
  readonly #random: Random;
  readonly #isGo: boolean;

  constructor(random: Random, isGo: boolean) {
    this.#random = random;
    this.#isGo = isGo;
  }

  #text(): string {
    const { pick, chance } = bind(this.#random);
    if (chance(0.55)) return pick(TEXTS);
    if (!this.#isGo)
      return pick([
        '{{a}}',
        '{{ b }}-{{a}}',
        '{{path}}',
        '{{values.v}}',
        '{{name}}',
        '{{metadata.labels.env}}',
        '{{path[0]}}',
        '{{nested.b}}',
        '{{ nope',
      ]);
    return pick([
      '{{.a}}',
      '{{ .b }}-{{ .a }}',
      '{{.path.basename}}',
      '{{ .values.v }}',
      '{{.name | default "none"}}',
      '{{ dig "nested" "b" "none" . }}',
      '{{ range $k, $v := .nested }}{{$k}}{{end}}',
      '{{ .metadata.labels.env }}',
      '{{ if .a }}x{{ else }}y{{ end }}',
      '{{ .n }}',
      '{{ .a | normalize }}',
    ]);
  }

  #values(): object {
    return bind(this.#random).chance(0.4) ? { values: { v: this.#text(), w: this.#text() } } : {};
  }

  #element(): object {
    const { pick, chance, int } = bind(this.#random);
    const result: Record<string, unknown> = { a: pick(['1', '2', '3']) };
    for (const key of KEYS.slice(1)) if (chance(0.4)) result[key] = this.#text();
    if (chance(0.25)) result['values'] = { v: this.#text() };
    if (chance(0.12)) result['nested'] = { b: this.#text(), list: [int(5), 'x', null] };
    if (chance(0.06)) result['n'] = pick([1, 2.5, true, null]);
    return result;
  }

  #selector(): object {
    const { pick, chance } = bind(this.#random);
    if (chance(0.75)) return {};
    const key = pick([
      'a',
      'b',
      'env',
      'values.v',
      'path',
      'nested.b',
      'metadata.labels.env',
      'path.basename',
    ]);
    if (chance(0.5)) return { selector: { matchLabels: { [key]: pick(['1', 'a', 'b']) } } };
    const operator = pick(['In', 'NotIn', 'Exists', 'DoesNotExist']);
    const values = operator.endsWith('In') ? { values: ['1', 'a'] } : {};
    return { selector: { matchExpressions: [{ key, operator, ...values }] } };
  }

  #template(): object {
    const { pick, chance } = bind(this.#random);
    if (chance(0.7)) return {};
    return {
      template: {
        metadata: {
          ...(chance(0.5) && { name: `own-${this.#text()}` }),
          ...(chance(0.5) && { labels: { [pick(['l', 'm'])]: this.#text() } }),
          ...(chance(0.2) && { annotations: {} }),
        },
        spec: {
          project: pick(['', 'other']),
          destination: pick([{}, { name: 'staging' }, { namespace: 'own' }]),
          ...(chance(0.5) && {
            source: pick([
              { repoURL: '', path: 'own' },
              { repoURL: REPO, helm: { valueFiles: ['x'] } },
            ]),
          }),
          ...(chance(0.3) && {
            syncPolicy: pick([{}, { automated: {} }, { automated: { prune: false }, syncOptions: ['X=y'] }]),
          }),
          ...(chance(0.2) && { info: [{ name: 'i', value: this.#text() }] }),
        },
      },
    };
  }

  next(depth: number): object {
    const { pick, chance, int } = bind(this.#random);
    const common = { ...this.#template(), ...this.#values() };
    const nested = (count: number): object[] => Array.from({ length: count }, () => this.next(depth - 1));
    const kind = pick(
      depth > 0
        ? ['list', 'list', 'clusters', 'git', 'matrix', 'matrix', 'merge']
        : ['list', 'list', 'clusters', 'git'],
    );
    switch (kind) {
      case 'list':
        return {
          list: {
            elements: Array.from({ length: int(4) }, () => this.#element()),
            ...this.#template(),
            ...(chance(0.1) && { requeueAfterSeconds: 9 }),
          },
          ...this.#selector(),
        };
      case 'clusters':
        return {
          clusters: {
            ...common,
            ...(chance(0.4) && { selector: { matchLabels: { env: this.#text() } } }),
            ...(chance(0.1) && { flatList: true, selector: { matchLabels: { env: 'a' } } }),
          },
          ...this.#selector(),
        };
      case 'git': {
        const what = pick([
          { directories: [{ path: '*' }] },
          { directories: [{ path: pick(['a/*', '*/*', this.#text()]) }, { path: 'c_d', exclude: true }] },
          { files: [{ path: '**/config.json' }] },
          { files: [{ path: '*.yaml' }] },
        ]);
        const prefix = chance(0.15) ? { pathParamPrefix: 'my' } : {};
        return {
          git: { repoURL: REPO, revision: 'HEAD', ...what, ...prefix, ...common },
          ...this.#selector(),
        };
      }
      case 'matrix':
        return {
          matrix: { generators: nested(chance(0.95) ? 2 : int(4)), ...this.#template() },
          ...this.#selector(),
        };
      default:
        return {
          merge: {
            mergeKeys: pick([['a'], ['a'], ['a', 'b'], ['values.v'], ['server']]),
            generators: nested(chance(0.95) ? 2 + int(2) : 1),
            ...this.#template(),
          },
          ...this.#selector(),
        };
    }
  }

  template(): object {
    const { pick, chance } = bind(this.#random);
    return {
      metadata: {
        name: `app-${this.#text()}`,
        ...(chance(0.5) && { labels: { l: this.#text(), [this.#text()]: 'k' } }),
        ...(chance(0.3) && { annotations: { n: this.#text() } }),
        ...(chance(0.1) && { finalizers: [this.#text()] }),
        ...(chance(0.1) && { namespace: 'elsewhere' }),
      },
      spec: {
        project: 'default',
        destination: {
          server: pick(['https://kubernetes.default.svc', this.#text()]),
          namespace: this.#text(),
        },
        ...(chance(0.8)
          ? {
              source: {
                repoURL: REPO,
                path: this.#text(),
                ...(chance(0.3) && {
                  helm: {
                    parameters: [{ name: this.#text(), value: this.#text(), forceString: chance(0.5) }],
                    valuesObject: {
                      [this.#text()]: this.#text(),
                      deep: { n: 1, f: 1.5, x: [this.#text()], z: null },
                    },
                  },
                }),
              },
            }
          : {
              sources: [
                { repoURL: this.#text(), chart: 'c' },
                { repoURL: REPO, ref: 'r' },
              ],
            }),
        ...(chance(0.3) && {
          syncPolicy: { automated: { selfHeal: true }, retry: { limit: 3, backoff: { factor: 2 } } },
        }),
        ...(chance(0.2) && { ignoreDifferences: [{ kind: 'X', jsonPointers: [this.#text()] }] }),
        ...(chance(0.2) && { revisionHistoryLimit: pick([0, 5]) }),
      },
    };
  }

  patch(): string {
    return bind(this.#random).pick([
      'metadata:\n  labels:\n    patched: "yes"\n    l: null\n',
      `spec:\n  source:\n    helm:\n      valueFiles: [${this.#isGo ? '{{ .a | quote }}' : 'x'}]\n      parameters:\n      - {name: a, value: b}\n`,
      '{"spec": {"syncPolicy": {"syncOptions": ["A=b"], "automated": null}, "sources": [{"repoURL": "x", "path": "p"}]}}',
      `spec:\n  destination: {name: "${this.#text()}", server: null}\n`,
      '{{ if eq .a "1" }}\nmetadata: {annotations: {one: "1"}}\n{{ end }}',
      'spec: {project: other}',
    ]);
  }
}

const bind = (random: Random) => ({
  pick: <T>(items: readonly T[]): T => random.pick(items),
  chance: (probability: number): boolean => random.chance(probability),
  int: (limit: number): number => random.int(limit),
});

const scenarios: Record<string, WorldInput> = {};
const random = new Random(SEED ?? 1);
for (let index = 1; index <= 150; index++) {
  const { chance, pick, int } = bind(random);
  const isGo = chance(0.55);
  const generators = new Generators(random, isGo);
  const spec = {
    generators: Array.from({ length: 1 + int(2) }, () => generators.next(2)),
    template: generators.template(),
    ...(isGo && { goTemplate: true }),
    ...(isGo &&
      chance(0.5) && {
        goTemplateOptions: [
          pick(['missingkey=error', 'missingkey=zero', 'missingkey=default', 'missingkey=invalid']),
        ],
      }),
    ...(chance(0.25) && { templatePatch: generators.patch() }),
    ...(chance(0.2) && { syncPolicy: { preserveResourcesOnDeletion: chance(0.7) } }),
  };
  scenarios[`random ApplicationSet ${index}`] = generate(appSet(spec), WORLD);
}
compareScenarios('fuzz', scenarios);
