/** The commands `argocd admin notifications`, compared with the original. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import { NotificationTools } from '../../src/notifications/tools.ts';
import { FakeKubernetes } from '../applicationset/fake-kubernetes.ts';
import { originalAnswers } from '../support/conformance.ts';
import { CONTEXT, forOracle, guestbook, ORACLE, serviceOf, surroundings, type World } from './support.ts';

const DATA = {
  context: CONTEXT,
  'service.slack': 'token: $token',
  'template.short': 'message: "Hello {{.app.metadata.name}} <b> & {{.context.environment}}"',
  'template.long': `message: "${'long '.repeat(30)}"\nemail: {subject: s}`,
  'template.lines': 'message: |\n  first ü\n  second',
  'template.rich':
    'email: {subject: "{{.app.metadata.name}}", body: b}\nslack: {attachments: "[]", groupingKey: g}\nwebhook: {w: {method: GET}, a: {body: x}}',
  'template.broken': 'message: "{{.app.metadata.name.x}}"',
  'trigger.healthy':
    '- description: d\n  oncePer: app.status.sync.revision\n  when: app.status.health.status == "Healthy"\n  send: [short, long]\n- when: "false"\n  send: []',
  'trigger.other': '- when: app.missing.field > 1\n  send: [short]\n- send: [short]',
  'trigger.empty': '[]',
};
const NEEDS_FILE = '@APP@';

const COMMANDS: string[][] = [
  ...['trigger', 'template'].flatMap((kind) => [
    [kind, 'get'],
    ...['wide', 'name', 'json', 'yaml'].map((output) => [kind, 'get', '-o', output]),
    [kind, 'get', '-o', 'other'],
    [kind, 'get', 'unknown'],
    [kind, 'get', 'unknown', '-o', 'json'],
    [kind, 'get', 'unknown', '-o', 'yaml'],
  ]),
  ['trigger', 'get', 'healthy'],
  ['trigger', 'get', 'healthy', '-o', 'yaml'],
  ['template', 'get', 'rich', '-o', 'json'],
  ['trigger', 'run', 'healthy', NEEDS_FILE],
  ['trigger', 'run', 'other', NEEDS_FILE],
  ['trigger', 'run', 'empty', NEEDS_FILE],
  ...['short', 'long', 'lines', 'rich', 'broken', 'unknown'].map((name) => [
    'template',
    'notify',
    name,
    NEEDS_FILE,
  ]),
  ['template', 'notify', 'short', NEEDS_FILE, '--recipient', 'nothing:x'],
  [
    'template',
    'notify',
    'short',
    NEEDS_FILE,
    '--recipient',
    'console',
    '--recipient',
    'nothing',
    '--recipient',
    'console',
  ],
];
/** Other settings and applications. */
const WORLDS: [name: string, args: string[], change: Partial<World>][] = [
  ['invalid settings', ['trigger', 'get'], { data: { 'trigger.x': '- when: "a ="' } }],
  [
    'invalid settings and an application',
    ['template', 'notify', 'x', NEEDS_FILE],
    { data: { 'template.x': 'message: "{{"' } },
  ],
  ['no settings', ['template', 'get'], { data: {} }],
  ['no settings as JSON', ['trigger', 'get', '-o', 'json'], { data: {} }],
  ['one trigger', ['trigger', 'run', 'x', NEEDS_FILE], { data: { 'trigger.y': '[]' } }],
  ['application without a kind', ['trigger', 'run', 'healthy', NEEDS_FILE], { app: { a: '<1>' } }],
];

const directory = mkdtempSync(join(tmpdir(), 'notifications-'));
after(() => rmSync(directory, { recursive: true }));

function filesOf(world: World): Record<'configMapFile' | 'secretFile' | 'app', string> {
  const write = (name: string, object: unknown): string => {
    const file = join(directory, name);
    writeFileSync(file, typeof object === 'string' ? object : JSON.stringify(object));
    return file;
  };
  const manifest = (kind: string, name: string, more: object): string =>
    JSON.stringify({ apiVersion: 'v1', kind, metadata: { name }, ...more });
  return {
    // Other objects in the same file do not matter.
    configMapFile: write(
      'cm.yaml',
      `kind: List\n---\n---\n${manifest('ConfigMap', 'x', {})}\n---\n${manifest('ConfigMap', 'argocd-notifications-cm', { data: world.data })}`,
    ),
    secretFile: write(
      'secret.yaml',
      manifest('Secret', 'argocd-notifications-secret', { stringData: world.secret }),
    ),
    app: write('app.yaml', world.app),
  };
}

interface Printed {
  stdout: string;
  stderr: string;
  error?: string;
}

const signal = AbortSignal.timeout(20_000);

function toolsFor(
  world: World,
  printed: Printed,
  options: Partial<ConstructorParameters<typeof NotificationTools>[0]> = {},
): NotificationTools {
  return new NotificationTools({
    kube: new FakeKubernetes(),
    namespace: 'argocd',
    service: serviceOf(world),
    readStdin: async () => '',
    stdout: (text) => {
      printed.stdout += text;
    },
    stderr: (text) => {
      printed.stderr += text;
    },
    http: { env: {} },
    ...options,
  });
}

/** What a command line does with the tools. */
async function run(args: readonly string[], world: World): Promise<Printed> {
  const printed: Printed = { stdout: '', stderr: '' };
  const { app, ...files } = filesOf(world);
  const tools = toolsFor(world, printed, files);
  const [kind, verb, ...rest] = args.map((arg) => (arg === NEEDS_FILE ? app : arg));
  const flag = rest.findIndex((arg) => arg.startsWith('-'));
  const [name = '', resource = ''] = flag < 0 ? rest : rest.slice(0, flag);
  const values = flag < 0 ? [] : rest.slice(flag).filter((arg) => !arg.startsWith('-'));
  try {
    if (verb === 'run') await tools.runTrigger(name, resource, signal);
    else if (verb === 'notify') {
      await tools.notify(name, resource, values.length > 0 ? values : ['console:stdout'], signal);
    } else if (kind === 'trigger') await tools.printTriggers(name, values[0] ?? 'wide', signal);
    else await tools.printTemplates(name, values[0] ?? 'wide', signal);
  } catch (error) {
    printed.error = errorMessage(error);
  }
  return printed;
}

describe('the commands for notifications', () => {
  const world: World = { ...surroundings, data: DATA, app: guestbook };
  const cases = [
    ...COMMANDS.map((args) => ({ name: args.join(' '), args, world })),
    ...WORLDS.map(([name, args, change]) => ({ name, args, world: { ...world, ...change } })),
  ];
  const expected = originalAnswers(
    'notifications/tools',
    cases.map(({ args, world }) => ({ op: 'cli', p: { world: forOracle(world), args } })),
    ORACLE,
  );
  for (const [index, { name, args, world }] of cases.entries()) {
    it(name, async () => {
      const { result, error } = expected[index] ?? {};
      assert.deepEqual(await run(args, world), {
        ...(result as Printed),
        ...(error === undefined ? {} : { error }),
      });
    });
  }
});

describe('where the commands read from', () => {
  const NAMESPACE = 'argocd';
  const world: World = {
    ...surroundings,
    data: { 'template.t': 'message: "{{.secrets.token | toString}}"' },
    app: guestbook,
  };
  const configMap = {
    kind: 'ConfigMap',
    metadata: { name: 'argocd-notifications-cm', namespace: NAMESPACE },
    data: world.data,
  };
  const secret = {
    kind: 'Secret',
    metadata: { name: 'argocd-notifications-secret', namespace: NAMESPACE },
    data: { token: Buffer.from('ü').toString('base64') },
  };
  const notify = async (options: Parameters<typeof toolsFor>[2]): Promise<Printed> => {
    const printed: Printed = { stdout: '', stderr: '' };
    await toolsFor(world, printed, options).notify('t', 'guestbook', ['console:stdout'], signal);
    return printed;
  };

  it('reads from the cluster by default', async () => {
    const kube = new FakeKubernetes([configMap, secret, guestbook]);
    assert.deepEqual(await notify({ kube }), { stdout: 'message: ü\n', stderr: '' });
  });

  it('reads from standard input', async () => {
    const kube = new FakeKubernetes([configMap, guestbook]);
    const readStdin = async (): Promise<string> => JSON.stringify(secret);
    assert.deepEqual(await notify({ kube, readStdin, secretFile: '-' }), {
      stdout: 'message: ü\n',
      stderr: '',
    });
  });

  it('needs no Secret', async () => {
    const kube = new FakeKubernetes([configMap, guestbook]);
    assert.deepEqual(await notify({ kube, secretFile: ':empty' }), {
      stdout: 'message: <nil>\n',
      stderr: '',
    });
  });

  it('reports what is missing', async () => {
    const message = 'secrets "argocd-notifications-secret" not found';
    assert.equal((await notify({})).stderr, `failed to create API: ${message}\n`);
    const kube = new FakeKubernetes([configMap, secret]);
    const { stderr } = await notify({ kube });
    assert.equal(stderr, 'failed to load resource: applications.argoproj.io "guestbook" not found\n');
    const { secretFile } = filesOf(world);
    assert.equal(
      (await notify({ kube, configMapFile: secretFile })).stderr,
      `failed to create API: file '${secretFile}' does not have '/ConfigMap/argocd-notifications-cm'\n`,
    );
  });
});
