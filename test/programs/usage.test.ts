/**
 * Compares the help of the programs, and what they say about wrong arguments, with the original.
 *
 * `RECORD=1 node --test test/programs/usage.test.ts` runs the original again. It also collects the names of all
 * environment variables in its code, whose directory is given by `ARGOCD_SOURCES`.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mapConcurrent } from '../../src/async.ts';
import { type Outcome, runProgram } from './support.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const SOURCES = process.env.ARGOCD_SOURCES ?? '/home/user/argoproj/argo-cd';
const FIXTURE = join(import.meta.dirname, '../fixtures/programs/usage.json.gz');

interface Case {
  readonly program: string;
  readonly args: readonly string[];
  /** When given, every variable that the original knows has this value. */
  readonly value?: string;
}

interface Recording {
  readonly variables: readonly string[];
  readonly outcomes: Readonly<Record<string, Outcome>>;
}

const SERVICES = [
  'argocd-server',
  'argocd-application-controller',
  'argocd-repo-server',
  'argocd-cmp-server',
  'argocd-commit-server',
  'argocd-notifications',
  'argocd-applicationset-controller',
];
const COMMANDS: readonly Case[] = [
  ...SERVICES.map((program) => ({ program, args: [] })),
  { program: 'argocd-dex', args: ['rundex'] },
  { program: 'argocd-dex', args: ['gendexcfg'] },
];
const WRONG_ARGUMENTS = [
  ['--nope'],
  ['--nope=1'],
  ['-x'],
  ['--loglevel'],
  ['--logformat', 'json', '--port'],
  ['--metrics-port', 'many'],
  ['--port=1.5'],
  ['--disable-tls=maybe'],
  ['--redisdb', '99999999999999999999'],
  ['--default-cache-expiration', 'soon'],
];
const VALUES = ['true', 'false', '7', '0', '-3', '5m', '90s', '1.5', 'a,b', 'text', 'k=v'];
const MORE_VALUES = ['100000000000', '0.25', 'gzip', ' 8 ', '1e3', '0x10', '1_000', 'T', 'info', '7d'];

const CASES: readonly Case[] = [
  ...COMMANDS.flatMap(({ program, args }) => [
    { program, args: [...args, '--help'] },
    { program, args: [...args, '-h', 'more'] },
    ...WRONG_ARGUMENTS.map((wrong) => ({ program, args: [...args, ...wrong] })),
    ...[...VALUES, ...MORE_VALUES].map((value) => ({ program, args: [...args, '--help'], value })),
  ]),
  ...[['--help'], [], ['help'], ['help', 'rundex'], ['nope'], ['--nope']].map((args) => ({
    program: 'argocd-dex',
    args,
  })),
  ...[
    ['help', 'version'],
    ['version', '--nope'],
    ['version', '--help'],
  ].map((args) => ({
    program: 'argocd-server',
    args,
  })),
  ...['argocd-server', 'argocd-dex'].flatMap((program) => [
    ...['bash', 'zsh', 'fish', 'powershell'].flatMap((shell) => [
      { program, args: ['completion', shell] },
      { program, args: ['completion', shell, '--no-descriptions'] },
      { program, args: ['help', 'completion', shell] },
    ]),
    { program, args: ['completion'] },
    { program, args: ['completion', '--help'] },
    { program, args: ['completion', 'csh'] },
    { program, args: ['help', 'nope'] },
    { program, args: ['__complete', ''] },
    { program, args: ['__complete', '--log'] },
  ]),
  ...[['--help'], ['--nope'], [], ['Password'], ['a', 'b']].map((args) => ({
    program: 'argocd-git-ask-pass',
    args,
  })),
];

/** Variables that choose something else than the default of a flag, or that make the original end with a panic. */
const LEFT_OUT = new Set([
  'ARGOCD_BINARY_NAME',
  'ARGOCD_CONFIG_DIR',
  'ARGOCD_GIT_ATTEMPTS_COUNT',
  'ARGOCD_OPTS',
  // The original takes the *name* of a flag from it.
  'ARGOCD_SERVER_METRICS_LISTEN_ADDRESS',
]);

const keyOf = ({ program, args, value }: Case): string => JSON.stringify([program, args, value ?? null]);

const environmentOf = ({ value }: Case, variables: readonly string[]): Record<string, string> => ({
  HOME: '/tmp',
  ...(value !== undefined && Object.fromEntries(variables.map((name) => [name, value]))),
});

function runOriginal({ program, args }: Case, env: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(ORIGINAL, args, { env: { ...env, ARGOCD_BINARY_NAME: program } }, (error, stdout, stderr) =>
      resolve({ status: Number(error?.code ?? 0), stdout, stderr }),
    );
  });
}

async function record(): Promise<Recording> {
  const directories = ['cmd', 'util', 'common', 'reposerver', 'server', 'commitserver', 'applicationset'];
  const found = execFileSync(
    'grep',
    ['-rhoE', '--include=*.go', '"(ARGOCD_|REDIS_|REPO_SERVER_REDIS_)[A-Z0-9_]+"', ...directories],
    { cwd: SOURCES, encoding: 'utf8' },
  );
  const variables = [...new Set(found.replaceAll('"', '').split('\n'))]
    .filter((name) => name !== '' && !LEFT_OUT.has(name) && !name.endsWith('_LOG_FORMAT'))
    .sort();
  const outcomes = await mapConcurrent(CASES, 4, async (item) => [
    keyOf(item),
    await runOriginal(item, environmentOf(item, variables)),
  ]);
  const recording = { variables, outcomes: Object.fromEntries(outcomes) as Record<string, Outcome> };
  writeFileSync(FIXTURE, gzipSync(JSON.stringify(recording), { level: 9 }));
  return recording;
}

/** Leaves out times and warnings about variables that no flag has. */
const comparable = ({ status, stdout, stderr }: Outcome): Outcome => ({
  status,
  stdout,
  stderr: stderr
    .replaceAll(/"time":"[^"]*"/g, '"time":""')
    .replaceAll(/^time="[^"]*" level=warning .*\n/gm, ''),
});

const recording: Recording =
  process.env.RECORD || !existsSync(FIXTURE)
    ? await record()
    : JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString());

describe('usage of the programs', () => {
  for (const item of CASES) {
    const name = [item.program, ...item.args, ...(item.value === undefined ? [] : [`with ${item.value}`])];
    it(name.join(' '), async () => {
      const original = recording.outcomes[keyOf(item)];
      assert.ok(original, 'the original has not been recorded with this case: run the test with RECORD=1');
      const env = environmentOf(item, recording.variables);
      const ours = await runProgram(item.program, item.args, { env });
      assert.deepEqual(comparable(ours), comparable(original));
    });
  }
});
