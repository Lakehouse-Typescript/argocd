/** The plugin generator, with the cases of `plugin_test.go`, compared with the original. */
import type { Route } from './mock-server.ts';
import { appSet, compareScenarios, configMap, generate, secret, template } from './scenarios.ts';
import type { WorldInput } from './world.ts';

const PATH = '/api/v1/getparams.execute';
const OUTPUT = { key1: 'val1', key2: { key2_1: 'val2_1', key2_2: { key2_2_1: 'val2_2_1' } }, key3: 123 };
const answer = (body: unknown, rest: Partial<Route> = {}): Route => ({
  path: PATH,
  method: 'POST',
  body: typeof body === 'string' ? body : JSON.stringify(body),
  ...rest,
});
const output = (...parameters: unknown[]): Route => answer({ output: { parameters } });

interface Setup {
  config?: Record<string, string>;
  spec?: object;
  set?: object;
  objects?: ReturnType<typeof secret>[];
}

const plugin = (route: Route, { config, spec, set, objects }: Setup = {}): WorldInput =>
  generate(
    appSet({
      generators: [
        {
          plugin: {
            configMapRef: { name: 'plugin' },
            input: { parameters: { pkey1: 'val1', pkey2: 'val2' } },
            ...spec,
          },
        },
      ],
      template: template('{{key1}}'),
      ...set,
    }),
    {
      routes: [route],
      objects: objects ?? [
        configMap('plugin', { baseUrl: '{{server}}', token: '$plugin.token', ...config }),
        secret('argocd-secret', { 'plugin.token': 'guestbook-token', other: 'x' }),
        secret('plugin-secret', { 'plugin.token': 'other-token' }),
      ],
    },
  );

const GO_TEMPLATE = {
  goTemplate: true,
  goTemplateOptions: ['missingkey=error'],
  template: template('{{ .key1 }}', {
    info: [
      { name: 'input', value: '{{ .generator.input.parameters }} {{ .key2 }} {{ add .key3 1 }}' },
      { name: 'json', value: '{{ toJson . }}' },
    ],
  }),
};
const secrets = [secret('argocd-secret', { 'plugin.token': 'guestbook-token' })];

compareScenarios('plugin', {
  'simple case': plugin(output(OUTPUT)),
  'simple case with values': plugin(output(OUTPUT), {
    spec: {
      values: { valuekey1: 'valuevalue1', valuekey2: 'templated-{{key1}}', nested: '{{key2.key2_1}}' },
    },
  }),
  'simple case with gotemplate': plugin(output(OUTPUT), { set: GO_TEMPLATE }),
  'values with gotemplate': plugin(output(OUTPUT), {
    spec: { values: { one: '{{ .key2.key2_1 }}-{{ .key3 }}' } },
    set: GO_TEMPLATE,
  }),
  'values that miss a key': plugin(output(OUTPUT), {
    spec: { values: { one: '{{ .none }}' } },
    set: GO_TEMPLATE,
  }),
  'simple case with appended params': plugin(output({ ...OUTPUT, pkey2: 'valplugin' })),
  'no params': plugin(output(OUTPUT), { spec: { input: { parameters: {} } } }),
  'no input': plugin(output(OUTPUT), { spec: { input: {} } }),
  'nested input': plugin(output(OUTPUT), {
    spec: { input: { parameters: { list: ['a', 1, null], object: { x: { y: true } }, html: '<a & b>' } } },
  }),
  'empty return': plugin(answer({ input: { parameters: [] } })),
  'no content': plugin(answer('')),
  'several sets': plugin(output({ key1: 'a' }, { key1: 'b', list: [1, { x: 'y' }], none: null, empty: {} })),
  'numbers and booleans': plugin(output({ key1: 'a', int: 12345678, float: 1.5, big: 1e21, yes: true })),
  'wrong return': plugin(answer('wrong body ...')),
  'a list instead of an object': plugin(answer([])),
  'parameters that are no list': plugin(answer({ output: { parameters: 'x' } })),
  'an output that is no object': plugin(answer({ output: 'x' })),
  'no output': plugin(answer({ output: null })),
  null: plugin(answer('null')),
  'half of an answer': plugin(answer('{"output": {')),
  'null instead of a set': plugin(output(null, OUTPUT)),
  'a set that is no object': plugin(answer({ output: { parameters: ['x'] } })),
  'external secret': plugin(output(OUTPUT), { config: { token: '$plugin-secret:plugin.token' } }),
  'external secret without the key': plugin(output(OUTPUT), { config: { token: '$plugin-secret:none' } }),
  'an unknown key': plugin(output(OUTPUT), { config: { token: '$none' } }),
  'no secret': plugin(output(OUTPUT), {
    objects: [configMap('plugin', { baseUrl: '{{server}}', token: '$plugin.token' })],
  }),
  'no external secret': plugin(output(OUTPUT), { config: { token: '$none:plugin.token' } }),
  'no configmap': plugin(output(OUTPUT), { objects: secrets }),
  'no baseUrl': plugin(output(OUTPUT), {
    objects: [configMap('plugin', { token: '$plugin.token' }), ...secrets],
  }),
  'an empty baseUrl': plugin(output(OUTPUT), { config: { baseUrl: '' } }),
  'no token': plugin(output(OUTPUT), {
    objects: [configMap('plugin', { baseUrl: '{{server}}' }), ...secrets],
  }),
  'a baseUrl with a slash': plugin(output(OUTPUT), { config: { baseUrl: '{{server}}/' } }),
  'a baseUrl with a path': plugin(
    { ...output(OUTPUT), path: `/plugins/one${PATH}` },
    { config: { baseUrl: '{{server}}/plugins/one' } },
  ),
  'a timeout': plugin(output(OUTPUT), { config: { requestTimeout: '5' } }),
  'an invalid timeout': plugin(output(OUTPUT), { config: { requestTimeout: '5s' } }),
  'a timeout that is too large': plugin(output(OUTPUT), {
    config: { requestTimeout: '99999999999999999999' },
  }),
  'an error with a message': plugin(answer({ message: 'not today' }, { status: 400 })),
  'an error with an error': plugin(answer({ error: 'not today' }, { status: 500 })),
  'an error with both': plugin(answer({ message: 'one', error: 'two' }, { status: 500 })),
  'an error with other JSON': plugin(answer({ message: 1 }, { status: 500 })),
  'an error with a list': plugin(answer([1], { status: 500 })),
  'an error as text': plugin(answer('not found', { status: 404 })),
  'an error without content': plugin(answer('', { status: 401 })),
  'an interval': plugin(output(OUTPUT), { spec: { requeueAfterSeconds: 30 } }),
  'a selector': {
    ...plugin(output({ key1: 'a', nested: { x: 'y' } }, { key1: 'b' }), {
      set: {
        generators: [
          {
            plugin: { configMapRef: { name: 'plugin' }, input: { parameters: {} } },
            selector: { matchLabels: { 'nested.x': 'y' } },
          },
        ],
      },
    }),
  },
  'in a matrix': plugin(output({ key1: 'a' }, { key1: 'b' }), {
    set: {
      generators: [
        {
          matrix: {
            generators: [
              { list: { elements: [{ stage: 'dev' }, { stage: 'prod' }] } },
              { plugin: { configMapRef: { name: 'plugin' }, input: { parameters: { stage: '{{stage}}' } } } },
            ],
          },
        },
      ],
      template: template('{{key1}}-{{stage}}'),
    },
  }),
});
