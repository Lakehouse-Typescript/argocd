/** Plugin servers and clients. The tables are those of cmpserver/plugin/{config,plugin}_test.go in the original. */
import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Command } from '../../src/api/types.ts';
import { sleep } from '../../src/async.ts';
import type { GitCredentials } from '../../src/git/creds.ts';
import { stringifyJson } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { PluginClient, packForPlugin } from '../../src/repo/plugin-client.ts';
import { type PluginConfig, parsePluginConfig, readPluginConfig } from '../../src/repo/plugin-config.ts';
import { PluginServer } from '../../src/repo/plugin-server.ts';
import { findPlugin, pluginManifests } from '../../src/repo/plugins.ts';
import { temporaryDirectory } from '../git/support.ts';
import { missingTool, Workspace } from './support.ts';

const MANIFEST = '{"apiVersion":"v1","data":{"foo":"bar"},"kind":"ConfigMap","metadata":{"name":"my-map"}}';
const ORIGINAL = '/opt/oracle/bin/argocd';

/** The configuration of a plugin with these settings. */
const config = (spec: object, name = 'some-plugin'): PluginConfig =>
  parsePluginConfig(
    stringifyJson({
      kind: 'ConfigManagementPlugin',
      metadata: { name },
      spec: { generate: { command: ['cat', 'cm.yaml'] }, ...spec },
    }),
  );

async function start(
  pluginConfig: PluginConfig,
  socketDirectory = temporaryDirectory(),
  workDirectory = join(temporaryDirectory(), 'work'),
): Promise<PluginServer> {
  const server = await PluginServer.start({ config: pluginConfig, socketDirectory, workDirectory });
  after(() => server.close());
  return server;
}

const kustomizeDirectory = (): string => new Workspace('plugin').path('plugin', 'kustomize');

/** Calls a plugin with the files of a directory. */
async function ask<T>(
  socketPath: string,
  work: (client: PluginClient, files: Awaited<ReturnType<typeof packForPlugin>>) => Promise<T>,
  env: readonly string[] = ['ENV_VAR=1'],
  directory = kustomizeDirectory(),
  app = '.',
): Promise<T> {
  const client = await PluginClient.connect(socketPath);
  const files = await packForPlugin(join(directory, app), directory, env, []);
  try {
    return await work(client, files);
  } finally {
    await files.close();
    client.close();
  }
}

const run = (command: Command['command'], args: string[] = []) => ({ command, args });

test('configuration files', async () => {
  const cases: [string, RegExp][] = [
    ['metadata:\n', /^invalid plugin configuration file\. metadata\.name should be non-empty$/],
    ['metadata:\n  name: ""\n', /^invalid plugin configuration file\. metadata\.name should be non-empty$/],
    [
      'kind: invalid\nmetadata:\t\n  name: name\n',
      /^invalid plugin configuration file\. kind should be ConfigManagementPlugin, found invalid$/,
    ],
    [
      'kind: ConfigManagementPlugin\nmetadata:\n  name: name\n',
      /^invalid plugin configuration file\. spec\.generate command should be non-empty$/,
    ],
    ['metadata: {name: 5}', /metadata\.name should be a string/],
    ['a: [', /invalid plugin configuration file: yaml/],
  ];
  for (const [text, message] of cases) throws(() => parsePluginConfig(text), { message });
  await rejects(readPluginConfig('/does-not-exist'), /open \/does-not-exist\/plugin.yaml: no such file/);
  const { metadata, spec } = await readPluginConfig(join(kustomizeDirectory(), 'config'));
  deepEqual(
    [metadata.name, spec.version, spec.discover?.find?.glob],
    ['kustomize', 'v1.0', '**/kustomization.yaml'],
  );
});

test('sockets have the name and version of the plugin', async () => {
  const directory = temporaryDirectory();
  equal((await start(config({}, 'name'), directory)).socketPath, join(directory, 'name.sock'));
  equal(
    (await start(config({ version: 'v1' }, 'name'), directory)).socketPath,
    join(directory, 'name-v1.sock'),
  );
  await rejects(
    PluginServer.start({ config: config({}, '../name'), socketDirectory: directory }),
    /invalid plugin name/,
  );
});

test('finds out whether it supports a source', async () => {
  const cases: [object, boolean | RegExp, boolean][] = [
    [{ fileName: 'kustomization.yaml' }, true, true],
    [{ fileName: 'config/plug*.yaml' }, true, true],
    [{ fileName: 'not_found.yaml' }, false, true],
    [{ fileName: '[' }, /match repository error: .*syntax error in pattern/, true],
    [{ find: { glob: '**/*/plugin.yaml' } }, true, true],
    [{ find: { glob: '**/plugin.yaml' } }, true, true],
    [{ find: { glob: 'conf{ig,x}/pl[tu]gin.yaml' } }, true, true],
    [{ find: { glob: '*.yaml' } }, true, true],
    [{ find: { glob: '*/plugin' } }, false, true],
    [{ find: { glob: '**/*/not_found.yaml' } }, false, true],
    [{ find: { glob: 'cm.yaml' } }, true, true],
    [
      { find: { glob: 'does-not-exist' } },
      /error finding glob match for pattern .*: file does not exist/,
      true,
    ],
    [{ find: run(['echo', 'test']) }, true, true],
    [{ find: run(['echo']) }, false, true],
    [{ find: run(['sh', '-c', 'echo -n $ENV_VAR']) }, true, true],
    [{ find: run(['sh', '-c', 'printf "%s" "$ENV_NO_VAR"']) }, false, true],
    [{ find: run(['cat', 'nil']) }, /error running find command: `cat nil` failed exit status 1/, true],
    [{}, false, false],
  ];
  for (const [discover, isSupported, isDiscoveryEnabled] of cases) {
    const { socketPath } = await start(config({ discover }));
    const answer = ask(socketPath, (client, files) => client.matches(files));
    if (isSupported instanceof RegExp) await rejects(answer, { message: isSupported });
    else deepEqual(await answer, { isSupported, isDiscoveryEnabled }, JSON.stringify(discover));
    const isDiscoveryConfigured = isDiscoveryEnabled;
    deepEqual(await ask(socketPath, (client) => client.configuration()), {
      isDiscoveryConfigured,
      provideGitCreds: false,
    });
  }
});

test('generates manifests', async () => {
  const generate = async (spec: object, env?: string[], app = '.'): Promise<string[]> => {
    const { socketPath } = await start(config(spec));
    return ask(socketPath, (client, files) => client.manifests(files), env, kustomizeDirectory(), app);
  };
  deepEqual(await generate({}), [MANIFEST]);
  deepEqual(await generate({ generate: run(['cat'], ['../cm.yaml']) }, [], 'config'), [MANIFEST]);
  const init = run(['sh', '-c', 'echo "a: $NAME\nkind: A" > generated.yaml; echo ignored']);
  const cat = run(['cat', 'generated.yaml', 'generated.yaml']);
  deepEqual(await generate({ init, generate: cat }, ['NAME=x', 'NAME=y=z']), ['{"a":"y=z","kind":"A"}']);
  const failures: [object, RegExp][] = [
    [
      { generate: run(['bad-command']) },
      /^rpc error: code = Unknown desc = error generating manifests: exec: "bad-command": executable file not found in \$PATH$/,
    ],
    [{ generate: run(['echo', 'invalid yaml: }']) }, /failed to unmarshal manifest/],
    [{ init: run(['false']) }, /`false` failed exit status 1/],
    [{ generate: run(['sh', '-c'], ['echo "to stderr" >&2; exit 3']) }, /failed exit status 3: to stderr/],
  ];
  for (const [spec, message] of failures) await rejects(generate(spec), { message });
  await rejects(generate({}, [], '../..'), /illegal appPath: out of workDir bound/);
});

test('announces parameters', async () => {
  const parameters = async (settings: object, env?: string[]): Promise<object[]> => {
    const { socketPath } = await start(config({ parameters: settings }));
    return ask(socketPath, (client, files) => client.parameters(files), env);
  };
  const fixed = [{ name: 'static-a' }, { name: 'static-b', map: { a: 'b' }, array: ['c'], required: true }];
  const dynamic = (text: string) => ({ static: fixed, dynamic: run(['echo'], [text]) });
  deepEqual(await parameters({ static: fixed }), fixed);
  deepEqual(await parameters(dynamic('[]')), fixed);
  const list = '[{"name": "dynamic-a"}, {"name": "dynamic-b", "unknown": 1}]';
  deepEqual(await parameters(dynamic(list)), [{ name: 'dynamic-a' }, { name: 'dynamic-b' }, ...fixed]);
  await rejects(parameters(dynamic('[')), /unexpected end of JSON input/);
  await rejects(
    parameters(dynamic('[{"name": 1}]')),
    /cannot unmarshal number into Go struct field ParameterAnnouncement.name of type string/,
  );
  await rejects(
    parameters({ dynamic: run(['exit'], ['1']) }),
    /error executing dynamic parameter output command/,
  );
  throws(
    () => config({ parameters: { static: [{ name: ['a'] }] } }),
    /cannot unmarshal array into Go struct field ParameterAnnouncement.name of type string/,
  );
});

test('stops commands when the caller gives up', async () => {
  const directory = temporaryDirectory();
  const script = `trap 'echo stopped > ${directory}/marker; exit' TERM; touch ${directory}/started; sleep 20 & wait`;
  const workDirectory = join(directory, 'work');
  const pluginConfig = config({ generate: run(['sh', '-c', script]) });
  const { socketPath } = await start(pluginConfig, directory, workDirectory);
  const controller = new AbortController();
  const answer = ask(socketPath, (client, files) => client.manifests(files, controller.signal));
  while (!existsSync(join(directory, 'started'))) await sleep(20);
  controller.abort();
  await rejects(answer, { code: 'ABORTED' });
  while (!existsSync(join(directory, 'marker')) || readdirSync(workDirectory).length > 0) await sleep(20);
});

test('finds the plugin for a source', async () => {
  const socketDirectory = temporaryDirectory();
  const workspace = new Workspace('plugin', 'reposerver');
  const root = workspace.path('plugin', 'kustomize');
  const source = { appPath: root, root, env: ['A=b'] };
  const context = { socketDirectory, excluded: [], logger: silentLogger };
  const find = async (name: string, from = source): Promise<void> =>
    (await findPlugin(name, from, context)).close();
  const missing = { ...context, socketDirectory: '/does-not-exist' };
  await rejects(
    findPlugin('', source, missing),
    /^ArgoError: failed to list all plugins in dir: open \/does-not-exist: no such file or directory$/,
  );
  await rejects(find(''), /could not find plugin supporting the given repository$/);
  await start(config({}, 'no-discovery'), socketDirectory);
  await start(config({ discover: { fileName: 'other.yaml' } }, 'other'), socketDirectory);
  await find('no-discovery');
  await rejects(find(''), /could not find plugin supporting the given repository$/);
  const named = 'could not find cmp-server plugin with name';
  await rejects(find('other'), { message: `${named} "other" supporting the given repository` });
  await rejects(find('gone'), {
    message: `${named} "gone" supporting the given repository: error dialing to cmp-server for plugin gone.sock: error dial proxy: dial unix ${socketDirectory}/gone.sock: connect: no such file or directory`,
  });
  await rejects(find('../x'), {
    message: `${named} "../x" supporting the given repository: invalid socket file path, "../x.sock" is outside plugin socket dir "${socketDirectory}"`,
  });
  await start(config({ discover: { find: { glob: '**/kustomization.yaml' } } }, 'supports'), socketDirectory);
  await find('');
  const empty = workspace.path('empty');
  mkdirSync(empty);
  await rejects(
    find('', { ...source, appPath: empty, root: empty }),
    /error sending stream: no files to send/,
  );
});

test('gives plugins credentials only when they ask for them', async () => {
  const socketDirectory = temporaryDirectory();
  const generate = run(
    ['sh', '-c'],
    ['echo "{kind: A, user: \\"$GIT_USER\\", askpass: \\"$GIT_ASKPASS\\"}"'],
  );
  await start(config({ generate, provideGitCreds: true }, 'with'), socketDirectory);
  await start(config({ generate }, 'without'), socketDirectory);
  let open = 0;
  const credentials: Pick<GitCredentials, 'environment'> & GitCredentials = {
    environment: () => {
      open++;
      const close = async () => {
        open--;
      };
      return Promise.resolve({ variables: { GIT_USER: 'jane', GIT_ASKPASS: '/private/askpass' }, close });
    },
    authorization: () => Promise.resolve(undefined),
    userInfo: () => Promise.resolve({ name: '', email: '' }),
  };
  const root = kustomizeDirectory();
  const answers: object[] = [];
  let packed = 0;
  for (const name of ['with', 'without']) {
    const context = {
      socketDirectory,
      excluded: ['config'],
      logger: silentLogger,
      filesRoot: root,
      credentials,
    };
    const onFilesPacked = () => packed++;
    const source = { appPath: root, root, env: [] };
    answers.push(...(await pluginManifests(source, { ...context, name, onFilesPacked })));
  }
  deepEqual(answers, [
    { kind: 'A', user: 'jane', askpass: 'argocd' },
    { kind: 'A', user: '', askpass: '' },
  ]);
  deepEqual([open, packed], [0, 2]);
});

const withoutOriginal = existsSync(ORIGINAL) ? missingTool('kustomize') : 'the original is not installed';

test('talks to plugin servers of the original', { skip: withoutOriginal }, async () => {
  const socketDirectory = temporaryDirectory();
  const child = spawn(ORIGINAL, ['--config-dir-path', join(kustomizeDirectory(), 'config')], {
    env: {
      ...process.env,
      ARGOCD_BINARY_NAME: 'argocd-cmp-server',
      ARGOCD_PLUGINSOCKFILEPATH: socketDirectory,
      ARGOCD_CMP_WORKDIR: temporaryDirectory(),
    },
    stdio: 'ignore',
  });
  try {
    const socketPath = join(socketDirectory, 'kustomize-v1.0.sock');
    while (!existsSync(socketPath)) await sleep(20);
    const calls = await ask(
      socketPath,
      async (client, files) => ({
        configuration: await client.configuration(),
        match: await client.matches(files),
        manifests: await client.manifests(files),
        parameters: await client.parameters(files),
      }),
      ['MUST_BE_SET=yes'],
    );
    deepEqual(calls, {
      configuration: { isDiscoveryConfigured: true, provideGitCreds: false },
      match: { isSupported: true, isDiscoveryEnabled: true },
      manifests: [MANIFEST],
      parameters: [
        { name: 'dynamic-test-param', string: 'yes' },
        { name: 'test-param', string: 'test-value' },
      ],
    });
    await rejects(
      ask(socketPath, (client, files) => client.parameters(files), []),
      /^RpcError: rpc error: code = Unknown desc = get parameters announcement error: error executing dynamic/,
    );
  } finally {
    // It ignores other signals.
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
});

test('serves repo servers of the original', { skip: withoutOriginal }, async () => {
  const workspace = new Workspace('plugin');
  const { socketPath } = await start(await readPluginConfig(workspace.path('plugin', 'kustomize', 'config')));
  const app = workspace.path('plugin', 'kustomize');
  const request = {
    Repo: { repo: 'https://git.example.com/guestbook.git' },
    AppName: 'guestbook',
    ApplicationSource: { repoURL: 'https://git.example.com/guestbook.git', path: '.' },
  };
  writeFileSync(join(app, 'cm2.yaml'), 'not used');
  const call = `${stringifyJson({ op: 'generate', p: { App: app, Root: app, Revision: 'abc', Request: request } })}\n`;
  const child = spawn('/opt/oracle/bin/oracle-repo', [], {
    env: { ...process.env, ARGOCD_PLUGINSOCKFILEPATH: join(socketPath, '..') },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.end(call);
  let output = '';
  for await (const chunk of child.stdout) output += chunk;
  ok(output.includes(stringifyJson([MANIFEST])), output);
  ok(output.includes('"Plugin"'), output);
});
