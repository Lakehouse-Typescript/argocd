import { type Case, compareWithOriginal } from './support/compare.ts';
import { answers, apps } from './support/world.ts';

const cases: Record<string, Case> = {};
const add = (line: string, more: Partial<Case> = {}): void => {
  cases[line] = { args: line.split(' '), answers, ...more };
};

for (const format of ['', '-o wide', '-o name', '-o json', '-o yaml', '-o xml'])
  add(`app list ${format}`.trim());
add('app list -l team=web -p default -p platform -r https://git.example.com/apps.git -N argocd');
add('app list -c in-cluster');
add('app list --cluster production');
add('app list --path guestbook --files guestbook/a.yaml');
add('app list extra');
add('app list', {});
add('app list -l !x', { answers: { ...answers, 'ApplicationService/List': { items: [] } } });
add('app list -o json -l none', { answers: { ...answers, 'ApplicationService/List': { items: [] } } });
add('app list -o yaml -l none', { answers: { ...answers, 'ApplicationService/List': { items: [] } } });

for (const { metadata } of apps) {
  const { name } = metadata;
  for (const flags of ['', '--show-params', '--show-operation', '-o json', '-o yaml', '-o wide', '--refresh'])
    add(`app get ${name} ${flags}`.trim());
  for (const position of [-1, 0, 1, 2, 3, 4])
    add(`app get ${name} --show-params --source-position ${position}`);
  add(`app get ${name} --source-name chart --show-params`);
  add(`app get ${name} --source-name none`);
  add(`app history ${name}`);
  add(`app history ${name} -o id`);
}
add('app get');
add('app get none');
add('app get a b');
add('app get argocd/guestbook --hard-refresh -N other');
add('app get guestbook -N argocd -o xml');
add('app get guestbook --source-position 1 --source-name chart');
add('app history');
add('app history none');
add('app history guestbook -N team-a');

compareWithOriginal('app-read', cases);
