import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { programCompletion } from '../../src/cli/completion/program.ts';
import { helpCommand } from '../../src/cli/help-command.ts';
import type { Command } from '../../src/cli/parser/command.ts';
import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const plugins = mkdtempSync(join(tmpdir(), 'argocd-plugins-'));
after(() => rmSync(plugins, { recursive: true }));
for (const name of ['argocd-hello', 'argocd-app-more'])
  writeFileSync(join(plugins, name), '#!/bin/sh\n', { mode: 0o755 });

const add = (args: readonly string[], env: Record<string, string> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = {
    args,
    config: null,
    places: () => ({ '{plugins}': plugins }),
    env: { PATH: '{plugins}:/usr/bin:/bin', ...env },
  };
};

for (const shell of ['bash', 'zsh', 'fish', 'powershell', 'tcsh', '']) add(['completion', shell]);
add(['completion']);
add(['completion', 'bash', 'zsh']);

const complete = (line: string, env: Record<string, string> = {}): void =>
  add([env['name'] ?? '__complete', ...line.split(' ')], env);
add(['__complete']);
for (const line of [
  '',
  'a',
  'app ',
  'app l',
  'app list -',
  'app list --o',
  'app list -o ',
  'app list -o=x',
  'app list --output=wi',
  'app list --none ',
  'app list --none=x',
  'app list --refresh ',
  'app get name ',
  'app create --file ',
  'app create -f ',
  'app create -f=',
  'app create -f x --f',
  'app create --label a=b --l',
  'app actions run x restart --',
  'app actions run x restart --kind Deployment --k',
  'app actions run x restart ',
  'app get --help ',
  'app get -- -',
  'app get -- --o',
  'app get -o json -- -o ',
  'app wait --timeout x ',
  'app wait --timeout ',
  'none ',
  'none --x',
  '--server ',
  '--server x ',
  '--server x a',
  '--se',
  '-',
  'help ',
  'help a',
  'ctx --d',
  'ctx --delete ',
  'admin settings --argocd-cm-path x r',
  'admin settings rbac c',
  'admin --loglevel debug ',
  'version --client ',
  'version --cl',
])
  complete(line);
complete('app l', { ARGOCD_COMPLETION_DESCRIPTIONS: '0' });
complete('app l', { COBRA_COMPLETION_DESCRIPTIONS: 'false' });
complete('app l', { COBRA_COMPLETION_DESCRIPTIONS: 'x' });
add(['__completeNoDesc', 'app', 'l']);
add(['__completeNoDesc', '--ser']);

const WORDS = [
  'app',
  'proj',
  'role',
  'get',
  'list',
  'set',
  'admin',
  'cluster',
  'x',
  '-o',
  '-',
  '--',
  '--s',
  '--server',
  '--name=y',
  '-f',
  '--file',
  '--grpc-web',
  '-h',
  'json',
  '',
];
for (let i = 0; i < 80; i++)
  add(['__complete', ...Array.from({ length: 1 + random.int(5) }, () => random.pick(WORDS))]);

const dex: Command = {
  use: 'argocd-dex',
  commands: [...programCompletion('argocd-dex'), helpCommand('argocd-dex')],
};
const shells = ['bash', 'zsh', 'fish', 'powershell'];
for (const args of [
  ['completion'],
  ['completion', '--help'],
  ['completion', 'tcsh'],
  ['completion', 'bash', 'x'],
  ['__complete', 'comp'],
  ['__complete', 'completion', 'b'],
  ['__complete', 'completion', 'bash', ''],
  ['__complete', 'completion', 'bash', '--no'],
  ...shells.flatMap((shell) => [
    ['completion', shell],
    ['completion', shell, '--no-descriptions'],
    ['completion', shell, '--help'],
  ]),
])
  cases[`argocd-dex ${args.join(' ')}`] = {
    args,
    config: null,
    env: { ARGOCD_BINARY_NAME: 'argocd-dex' },
    root: dex,
  };

compareWithOriginal('completion', cases);
