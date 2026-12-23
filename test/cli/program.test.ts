/** How the program reads its arguments, its plugins and the rights of its files. */
import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { answers } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (args: readonly string[], more: Partial<Case> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = { args, answers, ...more };
};
const line = (text: string, more?: Partial<Case>): void => add(text.split(' '), more);

/** The plugins of the original's own tests, and some that are harder to find. */
const programs = {
  'bin/argocd-hello': '#!/bin/sh\necho "Hello from argocd-hello $# $*"\n',
  'bin/argocd-version': '#!/bin/sh\necho "never"\n',
  'bin/argocd-fail': '#!/bin/sh\necho "to stderr" >&2\nexit 5\n',
  'bin/argocd-crash': '#!/bin/sh\nkill -9 $$\n',
  'bin/argocd-echo': '#!/bin/sh\nread line; echo "got $line"; echo "$ARGOCD_X"\n',
  'bin/argocd-no-interpreter': '#!/none/sh\n',
  'bin/argocd-with-dash': '#!/bin/sh\necho dash\n',
  'other/argocd-hello': '#!/bin/sh\necho "the other one"\n',
};
const files = { 'bin/argocd-data': 'text', 'bin/argocd-directory/file': '' };
const plugin = (text: string, more: Partial<Case> = {}): void => line(text, { programs, files, ...more });
for (const text of [
  'hello',
  'hello a b --flag --other=x -- c',
  'hello --help',
  'version --client --short -o x',
  'fail',
  'crash',
  'no-interpreter',
  'with-dash',
  'data',
  'directory',
  'none',
  'none --help',
  '--loglevel debug hello',
  '--logformat text none',
  '--nope hello',
  'app hello',
  'hel',
  'versoin',
  'ap',
  'xyzxyz',
])
  plugin(text);
add(['hello', 'one argument', '', '$HOME', '"'], { programs });
add([''], { programs });
add(['-'], { programs });
add(['--'], { programs });
plugin('echo', { input: 'words\n', env: { ARGOCD_X: 'variable' } });
for (const PATH of [
  '',
  'bin',
  './bin',
  ':/bin',
  '{home}/none:{home}/other:{home}/bin',
  'bin:{home}/other',
  '/bin:{home}/bin/argocd-data',
])
  plugin('hello', { env: { PATH } });
plugin('hello', { env: { ARGOCD_OPTS: '--loglevel debug' } });
plugin('hello', { config: 'broken: [' });

for (const mode of [0o400, 0o600, 0o640, 0o644, 0o666, 0o700, 0o777, 0o000, 0o200, 0o604])
  for (const text of ['context', 'account list', 'version --client', 'configure --prompts-enabled'])
    line(text, {
      configMode: mode,
      answers: { ...answers, 'AccountService/ListAccounts': {} },
      editLog: withoutClient,
      edit: withoutClient,
    });

function withoutClient(text: string): string {
  return text.replace(/^argocd: .*(\n {2}\w+: .*)*/m, 'argocd: …');
}

/** Mistakes and unusual ways to write commands and flags. */
for (const text of [
  'app lst',
  'app gett x',
  'app',
  'app nothing here',
  'proj rol',
  'proj role lst',
  'cluster ad',
  'repo ls',
  'cert list-',
  'help',
  'help app',
  'help app lst',
  'help none',
  'help none x',
  'app help',
  'app help list',
  'app list extra words',
  'app list --outpu name',
  'app list -x',
  'app list -ox',
  'app list -o',
  'app list --output',
  'app list --output=',
  'app list -o=name',
  'app list -oname',
  'app list -o name -o json --output wide',
  'app list -=x',
  'app list --=x',
  'app list ---x',
  'app list -',
  'app list -- -o name',
  'app list -l a=b -la=c',
  'app list -p a,b -p c',
  'app list -p "a,b"',
  'app list -p "a',
  'app list -p a"b',
  'app list --grpc-web=maybe',
  'app list --grpc-web=1',
  'app list --grpc-web=F',
  'app list --http-retry-max 0x10',
  'app list --http-retry-max 1_000',
  'app list --http-retry-max 010',
  'app list --http-retry-max -1',
  'app list --http-retry-max 9999999999',
  'app list --http-retry-max 99999999999999999999',
  'app list --http-retry-max 1.5',
  'app list --http-retry-max=',
  'app wait x --timeout -5',
  'app wait x --timeout 0b11 --operation',
  'app sync x --retry-backoff-duration 5 --async',
  'app sync x --retry-backoff-duration 1h2m3.5s --async --retry-limit 3',
  'app sync x --retry-backoff-duration 1x --async',
  'app sync x --retry-backoff-factor 0x2 --async --retry-limit 1',
  'app get --help=false x',
  'app get --help=x x',
  'app get x -h',
  '-h',
  '--help app get',
  '-h app',
  'app -h get',
  'app --plaintext list',
  '--plaintext app list',
  '--server {server} --plaintext app list',
  '--output name app list',
  'app list --plaintext extra',
  'cluster rotate-auth',
  'app set',
  'app create',
  'app wait',
  'app sync',
  'login',
  'proj create',
  'repo add',
  'cert add-tls',
  'gpg add',
  'app delete-resource x',
  'app patch-resource x --kind y',
  'app actions run x',
  'app actions run x restart --kind',
])
  line(text);
add(['app', 'list', '-o', '']);
add(['app', 'list', '--selector', ' ']);
add(['app', 'list', '-p', '']);
add(['app', 'list', '-p', '"x ""y"" z",b']);
add(['app', 'list', '-p', 'a\nb']);
add(['app', 'set', 'guestbook', '-p', 'a=b=c', '--helm-set', 'x=1,y=2', '--helm-set-string=a=b']);

const PIECES = [
  'app',
  'list',
  'get',
  'proj',
  'x',
  '-o',
  'json',
  '--output',
  '--output=name',
  '-ojson',
  '-h',
  '--help',
  '--',
  '-',
  '--grpc-web',
  '--grpc-web=x',
  '--plaintext',
  '--server',
  '{server}',
  '--nope',
  '-z',
  '--loglevel',
  'warn',
  '--selector',
  '-l',
  '',
  '--refresh',
  '--core=false',
  'version',
  '--client',
  '--logformat=text',
];
for (let i = 0; i < 150; i++)
  add(
    Array.from({ length: 1 + random.int(6) }, () => random.pick(PIECES)),
    { edit: withoutClient },
  );

compareWithOriginal('program', cases);
