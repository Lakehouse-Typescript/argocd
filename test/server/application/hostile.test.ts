/** Names and texts that try to reach something else: refused or harmless as in the original, and nothing breaks. */
import { test } from 'node:test';
import {
  accounts,
  application,
  finishOperations,
  guestbookObjects,
  passwords,
  prepareGuestbook,
  project,
} from './objects.ts';
import { type ApplicationStep, compareApplications } from './scene.ts';

/** Names that would leave their place in a URL, a file or a key when nobody looked. */
const NAMES = [
  '..',
  '../../namespaces/kube-system/secrets/x',
  'guestbook/../other',
  'guestbook?x=y',
  'guestbook#x',
  'guestbook%2f..',
  'guest book',
  'GUESTBOOK',
  'guestbook\n',
  'guestbook\u0000',
  '*',
  '__proto__',
  'constructor',
  '\u{1f642}',
  'x'.repeat(300),
];

const status = { sync: { status: 'Synced', comparedTo: { source: { repoURL: 'x' }, destination: {} } } };

test('names that are none', async (t) => {
  const admin = (step: Omit<ApplicationStep, 'as'>): ApplicationStep => ({ ...step, as: 'admin:login' });
  const root = '/api/v1/applications/guestbook';
  const text = (path: string, method = 'GET', body?: unknown): ApplicationStep =>
    admin({ path, method, ...(body !== undefined && { body }) });
  const steps = NAMES.flatMap((name): ApplicationStep[] => {
    const encoded = encodeURIComponent(name);
    const pod = `version=v1&kind=Pod&namespace=guestbook&resourceName=${encoded}`;
    return [
      text(`/api/v1/applications/${encoded}`),
      text(`/api/v1/applications/${encoded}`, 'PATCH', { patchType: 'merge', patch: '{}' }),
      text(`/api/v1/applications/${encoded}/sync`, 'POST', {}),
      text(`/api/v1/applications/${encoded}`, 'DELETE'),
      text(`${root}?appNamespace=${encoded}`),
      text(`${root}?project=${encoded}`),
      text(`/api/v1/applications?selector=${encoded}`),
      text(`${root}/resource?${pod}`),
      text(`${root}/resource?version=v1&kind=${encoded}&namespace=guestbook&resourceName=web`),
      text(`${root}/resource?version=${encoded}&kind=Service&namespace=guestbook&resourceName=web`),
      text(`${root}/pods/${encoded}/logs?namespace=guestbook`),
      text(`${root}/logs?podName=web-1-a&container=${encoded}`),
      text(`${root}/resource/actions/v2`, 'POST', {
        ...{ namespace: 'guestbook', resourceName: 'web', version: 'v1', group: 'apps', kind: 'Deployment' },
        action: name,
      }),
      text(`/api/v1/applicationsets/${encoded}`),
    ];
  });
  await compareApplications(t, 'hostile-names', {
    config: accounts,
    secret: passwords,
    objects: [project('default'), application('guestbook', { status }), ...guestbookObjects],
    places: { '<repo>': 'http://127.0.0.1:1/repo.git' },
    prepare: prepareGuestbook,
    control: finishOperations,
    steps,
  });
});
