import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { liveAnswers } from './support/live-world.ts';
import { Failure } from './support/scripted-server.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (args: readonly string[], more: Partial<Case> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = { args, answers: liveAnswers, ...more };
};
const line = (text: string, more?: Partial<Case>): void => add(text.split(' '), more);
const failing = (method: string): Partial<Case> => ({
  answers: { ...liveAnswers, [`ApplicationService/${method}`]: new Failure('PermissionDenied', 'no') },
});

/** The original prints fields and roots of trees in a random order, on which the width of columns can depend. */
const anyRows: Partial<Case> = { sortsOutput: true, edit: (output) => output.replace(/ +/g, ' ') };

for (const name of ['guestbook', 'none', 'argocd/guestbook', 'a b', ''])
  for (const command of ['resources', 'manifests', 'logs', 'actions list'])
    line(`app ${command} ${name}`.trim());
for (const flags of [
  '--output tree',
  '--output tree=detailed',
  '--output x',
  '--orphaned',
  '--orphaned --output tree',
  '--orphaned --output tree=detailed',
  '--project default',
])
  line(`app resources guestbook ${flags}`, anyRows);
line('app resources guestbook', failing('ResourceTree'));
line('app resources guestbook', { answers: { ...liveAnswers, 'ApplicationService/ResourceTree': {} } });
for (const flags of ['tree', 'tree=detailed']) line(`app get guestbook --output ${flags}`, anyRows);

for (const flags of [
  '--kind Service',
  '--kind Pod',
  '--kind Deployment -o yaml',
  '--kind Deployment -o json --show-managed-fields',
  '--kind Pod -o yaml',
  '--kind Pod -o json',
  '--kind Pod --resource-name web-1',
  '--kind Pod --resource-name none',
  '--kind none',
  '--kind Pod -o x',
  '--group apps --kind Deployment --filter-fields metadata.name,spec.replicas',
  '--kind Deployment --filter-fields spec.template.spec.containers.image -o json',
  '--kind Deployment --filter-fields spec.template.spec.containers -o yaml',
  '--kind Pod --filter-fields metadata.name,spec.containers.name',
  '--kind Service --filter-fields spec.ports.port,none.x',
  '--project default --kind ConfigMap',
  '',
])
  line(`app get-resource guestbook ${flags}`.trim(), /(yaml|json)/.test(flags) ? {} : anyRows);
line('app get-resource --kind Pod');
line('app get-resource guestbook --kind Pod', failing('GetResource'));

for (const action of ['restart', 'pause', 'none', 'apps/Deployment/restart', 'a/b/c/d'])
  for (const flags of [
    '--kind Deployment',
    '--kind Service',
    '--kind Pod --all',
    '--kind Pod',
    '--kind none',
  ])
    line(`app actions run guestbook ${action} ${flags}`);
line('app actions run guestbook restart');
line('app actions run guestbook');
line('app actions run guestbook restart --kind Deployment', failing('RunResourceActionV2'));
line('app actions run guestbook restart --kind Deployment', failing('ListResourceActions'));
for (const flags of [
  '-o yaml',
  '-o json',
  '-o x',
  '--kind Deployment',
  '--kind Pod',
  '--group apps',
  '--resource-name old-settings',
  '--namespace x',
])
  line(`app actions list guestbook ${flags}`);

const TARGET: Pool = {
  all: [true, 'false'],
  group: ['', 'apps', 'batch'],
  kind: ['Deployment', 'Pod', 'Service', 'ConfigMap', 'Job', 'none'],
  namespace: ['guestbook', 'other', ''],
  'resource-name': ['guestbook-ui', 'web-1', 'old-settings', 'none'],
  'app-namespace': ['argocd'],
  project: ['default'],
};
const PATCH: Pool = {
  ...TARGET,
  patch: ['{"spec":{"replicas":4}}', 'x'],
  'patch-type': ['application/merge-patch+json', 'application/json-patch+json', 'x'],
};
const DELETE: Pool = { ...TARGET, force: [true], orphan: [true] };
for (let i = 0; i < 40; i++) {
  add([
    'app',
    'patch-resource',
    'guestbook',
    '--kind',
    'Pod',
    '--patch={}',
    ...randomFlags(random, PATCH, 5),
  ]);
  add(['app', 'delete-resource', 'guestbook', '--kind', 'Deployment', ...randomFlags(random, DELETE, 5)]);
}
for (const command of ['patch-resource', 'delete-resource'])
  for (const flags of [
    '',
    'guestbook',
    'guestbook --kind Deployment',
    'guestbook --patch {}',
    'none --kind Pod --patch {}',
    'guestbook --kind Pod --all --patch {}',
  ])
    line(`app ${command} ${flags}`.trim());
line('app patch-resource guestbook --kind Service --patch {}', failing('PatchResource'));
line('app delete-resource guestbook --kind Service', failing('DeleteResource'));
line('app delete-resource guestbook --kind Service', failing('ManagedResources'));

for (const flags of [
  '--source live',
  '--source git',
  '--source x',
  '--revision v1',
  '--revisions v1',
  '--revisions v1 --source-positions 1',
  '--revisions v1 --revisions v2 --source-positions 1,2',
  '--revisions v1 --source-names chart',
  '--revisions v1 --source-names none',
  '--revisions v1 --source-names chart --source-positions 1',
  '--revisions v1 --source-positions 0',
  '--revisions v1 --source-positions 9',
])
  for (const name of ['guestbook', 'shop']) line(`app manifests ${name} ${flags}`);
line('app manifests guestbook', failing('GetManifests'));
line('app manifests guestbook --source live', failing('ManagedResources'));

for (const flags of [
  '-c web --tail 5 --since-seconds 7',
  '-p -m --filter x',
  '--group apps --kind Deployment --name guestbook-ui --namespace guestbook',
  '--until-time 2024-04-01T00:00:00Z',
  '--until-time 2024-02-01T00:00:00Z',
  '--until-time x',
  '--kind Pod --name web-1',
])
  line(`app logs guestbook ${flags}`);
line('app logs guestbook', failing('PodLogs'));

compareWithOriginal('app-resources', cases);
