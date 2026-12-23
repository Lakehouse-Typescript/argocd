import { Random, SEED } from '../support/conformance.ts';
import { CREATE, FILES, SPEC } from './support/app-flags.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import type { Answers } from './support/scripted-server.ts';
import { apps, guestbook, answers as known } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};

const answers: Answers = {
  ...known,
  'ApplicationService/Create': ({ application }) => Object(application),
  'ApplicationService/UpdateSpec': ({ spec }) => Object(spec),
  'ApplicationService/Patch': () => guestbook,
};

const add = (args: string | string[], more: Partial<Case> = {}): void => {
  const list = typeof args === 'string' ? args.split(' ') : args;
  cases[`${Object.keys(cases).length} ${list.join(' ')}`] = { args: list, answers, ...more };
};

const NAMES = [...apps.map(({ metadata }) => metadata.name), 'argocd/guestbook'];

for (const args of [
  'app create',
  'app create web --repo https://git.example.com/apps.git --path web --dest-server https://kubernetes.default.svc --dest-namespace web',
  'app create web --name other --repo https://git.example.com/apps.git',
  'app create a b --repo https://git.example.com/apps.git',
  'app create guestbook --repo https://git.example.com/apps.git --upsert',
  'app create guestbook --repo https://git.example.com/apps.git',
  'app create -f app.yaml',
  'app create -f app.json --set-finalizer',
  'app create -f two.yaml --app-namespace other',
  'app create -f app.yaml from-file --path changed -l a=b',
  'app create -f app.yaml wrong',
  'app create -f app.yaml --name wrong',
  'app create -f other.yaml',
  'app create -f missing.yaml',
  'app create -f values.yaml',
  'app create --file app.yaml --file two.yaml',
  'app set',
  'app set guestbook',
  'app set guestbook --validate=false',
  'app set none --path x',
  'app set shop --path x',
  'app set shop --source-position 5 --path x',
  'app set shop --source-position 0 --path x',
  'app set shop --source-position 3 --kustomize-image example.com/shop:v2',
  'app set shop --source-name chart --revision 0.5.0',
  'app set shop --source-name none --revision 0.5.0',
  'app set metrics -p image.tag=v4 -p new=1 --values-literal-file values.yaml',
])
  add(args, { files: FILES });
add('app create -f -', { input: FILES['app.yaml'], files: FILES });
add('app create -f - --upsert', { input: FILES['two.yaml'], files: FILES });

for (let i = 0; i < 90; i++)
  add(['app', 'create', random.pick(['web', 'shop', 'team-a/web']), ...randomFlags(random, CREATE, 6)], {
    files: FILES,
  });
for (let i = 0; i < 160; i++) {
  const position = random.chance(0.4) ? [`--source-position=${random.pick(['1', '2', '3', '0', '4'])}`] : [];
  add(['app', 'set', random.pick(NAMES), ...position, ...randomFlags(random, SPEC, 5)], { files: FILES });
}

const UNSET: Pool = {
  nameprefix: [true],
  namesuffix: [true],
  'kustomize-version': [true],
  'kustomize-namespace': [true],
  'kustomize-image': ['example.com/shop', 'example.com/web', 'none'],
  'kustomize-replica': ['web', 'none'],
  'ignore-missing-components': [true],
  parameter: ['image.tag', 'none'],
  values: ['values.yaml', 'none'],
  'values-literal': [true],
  'ignore-missing-value-files': [true],
  'pass-credentials': [true],
  'plugin-env': ['A', 'B', 'none'],
  ref: [true],
  'source-name': ['chart', 'values'],
  'app-namespace': ['team-a'],
};

for (const args of [
  'app unset',
  'app unset shop --ref',
  'app unset shop --source-position 2 --ref',
  'app unset shop --source-position 9 --ref',
  'app unset plug --ref',
  'app unset plug --ref --plugin-env A',
])
  add(args);
for (let i = 0; i < 80; i++) {
  const position = random.chance(0.6) ? [`--source-position=${random.pick(['1', '2', '3', '0'])}`] : [];
  add(['app', 'unset', random.pick(NAMES), ...position, ...randomFlags(random, UNSET, 4)]);
}
add('app unset metrics -p image.tag --prompts-enabled', { input: 'n\n' });
add('app unset metrics -p image.tag --prompts-enabled', { input: 'y\n' });

for (const args of [
  'app add-source',
  'app add-source guestbook --repo https://git.example.com/new.git',
  'app add-source shop --repo https://git.example.com/new.git --path x --ref y',
  'app add-source shop -N team-a --helm-chart x -p a=b -p image.tag=v2',
  'app add-source none --repo x',
  'app remove-source',
  'app remove-source shop',
  'app remove-source shop --source-position 0',
  'app remove-source shop --source-position 1',
  'app remove-source shop --source-position 3 -N team-a',
  'app remove-source shop --source-position 4',
  'app remove-source shop --source-name values',
  'app remove-source shop --source-name none',
  'app remove-source shop --source-name values --source-position 2',
  'app remove-source guestbook --source-position 1',
  'app remove-source none --source-position 1',
  'app patch',
  'app patch guestbook',
  'app patch guestbook --patch {"spec":{}}',
  'app patch argocd/guestbook --patch [] --type merge',
])
  add(args);
add('app remove-source shop --source-position 1 --prompts-enabled', { input: 'n\n' });
add('app remove-source shop --source-position 1 --prompts-enabled', { input: 'Yes\ny\n' });

for (const [editor, title] of [
  ['true', 'no change'],
  ['sed -i s/guestbook/changed/', 'change'],
  ['sed -i d', 'empty'],
  ['false', 'failure'],
  ['sh {home}/edit.sh broken.yaml', 'broken'],
  ['sh {home}/edit.sh list.yaml', 'other content'],
  ['sh {home}/edit.sh values.yaml', 'other fields'],
  ['missing-editor', 'missing'],
  ['"', 'bad quotes'],
])
  cases[`app edit: ${title}`] = {
    args: ['app', 'edit', 'guestbook'],
    answers,
    env: { EDITOR: editor ?? '' },
    files: FILES,
  };
add('app edit');
add('app edit none');

compareWithOriginal('app-change', cases);
