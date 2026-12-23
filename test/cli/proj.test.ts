import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { answers } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (args: string | string[], more: Partial<Case> = {}): void => {
  const list = typeof args === 'string' ? args.split(' ') : args;
  cases[`${Object.keys(cases).length} ${list.join(' ')}`] = { args: list, answers, ...more };
};

const FILES = {
  'project.yaml': `apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: web
spec:
  description: Web team
  sourceRepos: ['*']
`,
  'broken.yaml': 'spec: [\n',
  'wrong.yaml': 'metadata: {name: web}\nspec: {description: 5}\n',
};

const DESCRIPTION: Pool = {
  description: ['Web team', ''],
  dest: ['https://kubernetes.default.svc,web', 'https://a.example.com,*', 'broken', 'a,b,c'],
  src: ['https://git.example.com/a.git', '*'],
  'signature-keys': ['D56C4FCA57A46444', '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23', 'x'],
  'orphaned-resources': [true, 'false'],
  'orphaned-resources-warn': [true, 'false'],
  'allow-cluster-resource': ['Namespace', 'example.com/Secret', '/Namespace/web-*', 'a/b/c/d'],
  'deny-cluster-resource': ['ClusterRole', 'example.com/Secret/x'],
  'allow-namespaced-resource': ['apps/Deployment', 'Pod', 'a/b/c'],
  'deny-namespaced-resource': ['apps/Deployment', 'Pod', '*'],
  'source-namespaces': ['a,b', 'c'],
  'dest-service-accounts': ['https://a.example.com,web,deployer', 'a,b'],
};

for (const args of [
  'proj',
  'proj create',
  'proj create web',
  'proj create web --upsert',
  'proj create -f project.yaml',
  'proj create web -f project.yaml',
  'proj create other -f project.yaml',
  'proj create -f missing.yaml',
  'proj create -f broken.yaml',
  'proj set',
  'proj set platform',
  'proj set none --description x',
  'proj set platform --grpc-web=false',
  'proj delete',
  'proj delete web other',
  'proj list',
  'proj list -o json',
  'proj list -o yaml',
  'proj list -o name',
  'proj list -o xml',
  'proj get',
  'proj get none',
  'proj get default',
  'proj get platform',
  'proj get signed',
  'proj get platform -o yaml',
  'proj get platform -o json',
  'proj get platform -o xml',
  'proj add-signature-key',
  'proj add-signature-key platform x',
  'proj add-signature-key platform D56C4FCA57A46444',
  'proj add-signature-key platform 1111111111111111',
  'proj remove-signature-key platform 1111111111111111',
  'proj remove-signature-key platform D56C4FCA57A46444',
  'proj add-destination platform',
  'proj add-destination platform https://kubernetes.default.svc kube-system',
  'proj add-destination platform https://kubernetes.default.svc web',
  'proj add-destination platform production metrics --name',
  'proj add-destination platform staging metrics --name',
  'proj remove-destination platform https://kubernetes.default.svc kube-system',
  'proj remove-destination platform production metrics',
  'proj add-destination-service-account platform',
  'proj add-destination-service-account platform https://kubernetes.default.svc web deployer',
  'proj add-destination-service-account platform https://kubernetes.default.svc web other --service-account-namespace x',
  'proj add-destination-service-account platform https://kubernetes.default.svc web o* ',
  'proj add-destination-service-account platform https://kubernetes.default.svc web o --service-account-namespace *',
  'proj remove-destination-service-account platform https://kubernetes.default.svc web deployer',
  'proj remove-destination-service-account platform https://kubernetes.default.svc web none',
  'proj add-orphaned-ignore default apps Deployment',
  'proj add-orphaned-ignore platform apps ReplicaSet',
  'proj add-orphaned-ignore platform apps ReplicaSet --name web',
  'proj remove-orphaned-ignore platform apps ReplicaSet',
  'proj remove-orphaned-ignore platform apps ReplicaSet --name web',
  'proj remove-orphaned-ignore default apps ReplicaSet',
  'proj add-source platform https://git.example.com/apps',
  'proj add-source platform https://git.example.com/new.git',
  'proj add-source default x',
  'proj add-source x',
  'proj remove-source platform https://charts.example.com',
  'proj remove-source platform x',
  'proj add-source-namespace platform team-a',
  'proj add-source-namespace platform team-c',
  'proj remove-source-namespace platform team-a',
  'proj remove-source-namespace platform team-c',
  'proj windows',
  'proj windows list platform',
  'proj windows list default',
  'proj windows list platform -o json',
  'proj windows list platform -o yaml',
  'proj windows list default -o json',
  'proj windows list default -o yaml',
  'proj windows list platform -o xml',
  'proj windows list',
  'proj windows delete platform 0',
  'proj windows delete platform 7',
  'proj windows delete platform x',
  'proj windows delete platform',
  'proj windows enable-manual-sync platform 1',
  'proj windows disable-manual-sync platform 0',
  'proj windows enable-sync-overrun platform 0',
  'proj windows disable-sync-overrun platform 1',
  'proj windows disable-sync-overrun platform 9',
  'proj windows disable-sync-overrun platform',
  'proj windows disable-sync-overrun platform 99999999999999999999',
  'proj role',
  'proj role list',
  'proj role list platform',
  'proj role list default',
  'proj role list platform -o json',
  'proj role list platform -o yaml',
  'proj role list default -o json',
  'proj role list platform -o name',
  'proj role list platform -o xml',
  'proj role get platform',
  'proj role get platform none',
  'proj role get platform viewer',
  'proj role get platform auditor',
  'proj role get platform deployer',
  'proj role create platform deployer',
  'proj role create platform new --description x',
  'proj role delete platform deployer',
  'proj role delete platform auditor',
  'proj role delete platform none',
  'proj role add-group platform deployer x',
  'proj role add-group platform deployer example:admins',
  'proj role add-group platform none x',
  'proj role remove-group platform deployer example:platform',
  'proj role remove-group platform deployer x',
  'proj role remove-group platform none x',
  'proj role list-tokens platform deployer',
  'proj role list-tokens platform deployer -u',
  'proj role list-tokens platform viewer',
  'proj role list-token platform none',
  'proj role delete-token platform deployer 1709288430',
  'proj role remove-token platform deployer x',
  'proj role token-delete platform deployer 99999999999999999999',
  'proj role add-policy platform',
  'proj role add-policy platform deployer',
  'proj role add-policy platform deployer -a get -o web -r logs -p deny',
  'proj role add-policy platform deployer -a get -r unknown',
  'proj role add-policy platform none -a get',
  'proj role remove-policy platform deployer -a sync -o *',
  'proj role remove-policy platform deployer -a update -o web -p deny',
  'proj role remove-policy platform deployer -a none -o web',
  'proj source-integrity',
  'proj source-integrity git',
  'proj source-integrity git policies',
  'proj source-integrity git policies list',
  'proj source-integrity git policies list signed',
  'proj source-integrity git policies list platform',
  'proj source-integrity git policies list none',
  'proj source-integrity git policies add signed --gpg-mode strict --gpg-key D56C4FCA57A46444 --repo-url a,b',
  'proj source-integrity git policies add default --gpg-mode head --gpg-key 5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23,1111111111111111 --repo-url a',
  'proj source-integrity git policies add default --gpg-mode none',
  'proj source-integrity git policies add default --gpg-mode x',
  'proj source-integrity git policies add default',
  'proj source-integrity git policies add default --gpg-mode none --gpg-key x',
  'proj source-integrity git policies add none --gpg-mode none',
  'proj source-integrity git policies add',
  'proj source-integrity git policies delete signed',
  'proj source-integrity git policies delete signed 0 -y',
  'proj source-integrity git policies delete signed 0 2 1 --yes',
  'proj source-integrity git policies delete signed 3',
  'proj source-integrity git policies delete signed x',
  'proj source-integrity git policies delete signed -y -- -1',
  'proj source-integrity git policies delete platform 0',
  'proj source-integrity git policies update signed',
  'proj source-integrity git policies update signed 9 -y',
  'proj source-integrity git policies update platform 0 -y',
])
  add(args, { files: FILES });

add('proj create -f -', { input: FILES['project.yaml'] });
add('proj create other -f -', { input: FILES['project.yaml'] });
add('proj create -f -', { input: FILES['broken.yaml'] });
for (const input of ['n\n', 'y\n', 'no\n', 'YES\n', 'a\n', '']) {
  add('proj source-integrity git policies delete signed 2 0', { input });
  add('proj source-integrity git policies update signed 1 --gpg-mode head', { input });
  if (input === 'a\n') continue;
  add('proj delete web --prompts-enabled', { input });
  add('proj windows delete platform 1 --prompts-enabled', { input });
  add('proj role delete platform viewer --prompts-enabled', { input });
  add('proj role remove-group platform auditor example:audit --prompts-enabled', { input });
  add('proj role delete-token platform deployer 1709288430 --prompts-enabled', { input });
  add('proj role remove-policy platform deployer -a get -o * --prompts-enabled', { input });
}

for (const group of ['', 'apps', 'example.com'])
  for (const kind of ['Namespace', 'Deployment', 'Secret', 'ResourceQuota'])
    for (const command of [
      'allow-cluster-resource',
      'deny-cluster-resource',
      'allow-namespace-resource',
      'deny-namespace-resource',
    ]) {
      const list = random.pick([[], ['--list', 'allow'], ['-l', 'deny'], ['--list=white'], ['--list=black']]);
      const name = random.chance(0.2) ? ['web-*'] : [];
      add(['proj', command, 'platform', group, kind, ...name, ...list]);
    }
add('proj allow-cluster-resource platform a');

const claims = (value: object): string =>
  `${btoa('{"alg":"HS256","typ":"JWT"}')}.${btoa(JSON.stringify(value))}.c2lnbmF0dXJl`.replaceAll('=', '');
const tokens = [
  claims({ sub: 'proj:platform:deployer', iat: 1709288430, jti: 'one', iss: 'argocd' }),
  claims({ sub: 'proj:platform:deployer', iat: 1709288430.7, exp: 1909288430, jti: 'two' }),
];
for (const token of tokens)
  for (const flags of ['', '-t', '-e 12h', '-e 7d --id three', '--expires-in x'])
    add(`proj role create-token platform deployer ${flags}`.trim(), {
      answers: { ...answers, 'ProjectService/CreateToken': { token } },
    });

const WINDOW: Pool = {
  kind: ['allow', 'deny', 'other'],
  schedule: ['0 22 * * *', '* * * * 1-5', 'x', '@daily'],
  duration: ['1h', '30m', 'x', '1d'],
  applications: ['*', 'web-*,shop'],
  namespaces: ['web'],
  clusters: ['production,staging'],
  'manual-sync': [true],
  'sync-overrun': [true],
  'time-zone': ['Europe/Berlin', 'Mars/Base'],
  'use-and-operator': [true],
  description: ['Night', 'x'.repeat(256)],
};
const { kind: _kind, 'manual-sync': _m, 'sync-overrun': _s, 'use-and-operator': _a, ...UPDATE } = WINDOW;
for (let i = 0; i < 30; i++) {
  const basic = ['--kind=allow', '--schedule=1 2 * * *', '--duration=2h'].filter(() => random.chance(0.85));
  add(['proj', 'windows', 'add', 'platform', ...basic, ...randomFlags(random, WINDOW, 4)]);
  add([
    'proj',
    'windows',
    'update',
    'platform',
    random.pick(['0', '1', '5']),
    ...randomFlags(random, UPDATE, 4),
  ]);
}

const POLICY: Pool = {
  'gpg-mode': ['strict', 'head', 'none', 'x'],
  'repo-url': ['https://git.example.com/new,b'],
  'add-repo-url': ['https://git.example.com/*', 'https://git.example.com/new'],
  'delete-repo-url': ['https://git.example.com/*', '*'],
  'gpg-key': ['1111111111111111', '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23'],
  'add-gpg-key': ['1111111111111111', '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23', 'x'],
  'delete-gpg-key': ['1111111111111111', '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23', 'D56C4FCA57A46444'],
};
for (let i = 0; i < 40; i++)
  add([
    ...'proj source-integrity git policies update signed'.split(' '),
    random.pick(['0', '1', '2']),
    '-y',
    ...randomFlags(random, POLICY, 4),
  ]);

for (let i = 0; i < 40; i++) {
  add(['proj', 'create', 'web', ...randomFlags(random, DESCRIPTION, 4)]);
  add(['proj', 'set', random.pick(['platform', 'default']), ...randomFlags(random, DESCRIPTION, 4)]);
}

for (const [editor, title] of [
  ['true', 'no change'],
  ['sed -i s/Platform/Other/', 'change'],
  ['sh {home}/edit.sh broken.yaml', 'broken'],
  ['sh {home}/edit.sh wrong.yaml', 'wrong'],
])
  cases[`proj edit: ${title}`] = {
    args: ['proj', 'edit', 'platform'],
    answers,
    env: { EDITOR: editor ?? '' },
    files: {
      'broken.yaml': 'a: [1\n',
      'wrong.yaml': 'description: [1]\n',
      'edit.sh': 'cat "$2"\n[ -e done ] && exit\ntouch done\ncp "$1" "$2"\n',
    },
  };

compareWithOriginal('proj', cases);
