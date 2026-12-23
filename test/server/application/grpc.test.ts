/** What only works with gRPC, and Helm charts: the same answers as from the original. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sleep } from '../../../src/async.ts';
import type { messages, RpcClient } from '../../../src/rpc/index.ts';
import { command, serve, temporaryDirectory } from '../../git/support.ts';
import {
  accounts,
  application,
  finishOperations,
  guestbookObjects,
  passwords,
  prepareGuestbook,
  project,
} from './objects.ts';
import { asEverybody } from './programs.ts';
import { type Answer, type ApplicationScene, type ApplicationStep, compareApplications } from './scene.ts';

const status = { sync: { status: 'Synced', comparedTo: { source: { repoURL: 'x' }, destination: {} } } };
const world: Omit<ApplicationScene, 'steps'> = {
  config: accounts,
  secret: passwords,
  rbac: {
    'policy.csv': `p, alice, applications, get, default/*, allow
p, bob, applications, get, */*, allow
p, bob, applications, override, */*, allow`,
  },
  places: { '<repo>': 'http://127.0.0.1:1/repo.git' },
  objects: [
    project('web'),
    application('guestbook', { status }),
    application('files', { spec: { source: { repoURL: '<repo>', path: '.' } } }),
    ...guestbookObjects,
  ],
  control: finishOperations,
  prepare: prepareGuestbook,
};

const service = (client: RpcClient) => client.service('application.ApplicationService');
const users = ['admin:login', 'alice:login', 'bob:login', undefined];
const everybody = (path: string, call: NonNullable<ApplicationStep['call']>): ApplicationStep[] =>
  asEverybody(users, { path }).map((step) => ({ ...step, call }));

test('manifests of files that the client sends', async (t) => {
  const directory = temporaryDirectory();
  const manifest = 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: web\ndata:\n  password: c2VjcmV0\n';
  command(directory, 'sh', [
    '-c',
    // The same bytes in every run: their checksum is part of an answer.
    `printf '%s' "$1" > web.yaml && tar --mtime=@0 --owner=0 --group=0 -c web.yaml | gzip -n > files.tgz`,
    '-',
    manifest,
  ]);
  const archive = readFileSync(join(directory, 'files.tgz'));
  const { createHash } = await import('node:crypto');
  const checksum = createHash('sha256').update(archive).digest('hex');
  const send =
    (first: messages.ApplicationManifestQueryWithFilesWrapper, size = 100) =>
    async (client: RpcClient): Promise<unknown> => {
      const requests = async function* (): AsyncGenerator<messages.ApplicationManifestQueryWithFilesWrapper> {
        yield first;
        for (let start = 0; start < archive.length; start += size)
          yield { chunk: { chunk: archive.subarray(start, start + size) } };
      };
      return service(client).getManifestsWithFiles(requests());
    };
  await compareApplications(t, 'files', {
    ...world,
    steps: [
      ...everybody('right', send({ query: { name: 'files', checksum } })),
      ...everybody('other project', send({ query: { name: 'files', checksum, project: 'web' } })),
      {
        as: 'admin:login',
        path: 'wrong checksum',
        call: send({ query: { name: 'files', checksum: 'abc' } }),
      },
      { as: 'admin:login', path: 'no query', call: send({ chunk: { chunk: Buffer.from('x') } }) },
      { as: 'admin:login', path: 'unknown', call: send({ query: { name: 'nothing', checksum } }) },
    ],
  });
});

test('trees while they change', async (t) => {
  const steps = everybody('tree', async (client) => {
    const abort = new AbortController();
    const trees: unknown[] = [];
    const reading = (async () => {
      for await (const tree of service(client).watchResourceTree(
        { applicationName: 'guestbook' },
        { signal: abort.signal },
      )) {
        trees.push(tree);
        if (trees.length === 2) return;
      }
    })();
    await Promise.race([sleep(5000), reading]);
    abort.abort();
    await reading.catch((error: unknown) => {
      if (!abort.signal.aborted) throw error;
    });
    return trees;
  });
  await compareApplications(t, 'tree', { ...world, isBusy: true, steps });
});

test('charts', async (t) => {
  const directory = temporaryDirectory();
  const chart =
    'apiVersion: v2\nname: web\nversion: 1.2.3\ndescription: A website\nhome: https://example.com\nmaintainers:\n  - name: Jane\n    email: jane@example.com\n  - name: Joe\n';
  command(directory, 'sh', [
    '-c',
    `mkdir web && printf '%s' "$1" > web/Chart.yaml && tar -czf web-1.2.3.tgz web`,
    '-',
    chart,
  ]);
  const index =
    'apiVersion: v1\nentries:\n  web:\n    - name: web\n      version: 1.2.3\n      urls: [web-1.2.3.tgz]\n';
  const url = await serve((request, response) => {
    if (request.url === '/index.yaml') response.end(index);
    else if (request.url === '/web-1.2.3.tgz') response.end(readFileSync(join(directory, 'web-1.2.3.tgz')));
    else response.writeHead(404).end();
  });
  const source = { repoURL: '<charts>', chart: 'web', targetRevision: '1.x' };
  const paths = [
    '/chart/revisions/1.2.3/chartdetails',
    '/chart/revisions/9.9.9/chartdetails',
    '/chart/revisions/1.x/chartdetails',
    '/several/revisions/1.2.3/chartdetails?sourceIndex=1',
    '/several/revisions/1.2.3/chartdetails?sourceIndex=0',
    '/several/revisions/1.2.3/chartdetails',
  ].map((path) => ({ path: `/api/v1/applications${path}` }));
  // Only the original's own default directory is hidden in its messages.
  const adjust = (answer: Answer): Answer =>
    JSON.parse(
      JSON.stringify(answer).replace(/--destination [^ ]+/g, '--destination <path to cached source>'),
    );
  const scene: ApplicationScene = {
    ...world,
    places: { ...world.places, '<charts>': url },
    objects: [
      application('chart', { spec: { source } }),
      application('several', {
        spec: { source: undefined, sources: [{ repoURL: '<repo>', path: '.' }, source] },
      }),
    ],
    steps: asEverybody(['admin:login', 'bob:login', 'alice:login'], ...paths),
  };
  await compareApplications(t, 'charts', scene, adjust);
});

test('objects that cannot be compared by the cluster', async (t) => {
  const objects = (apiVersion: string, kind: string, name: string, more: object): string =>
    JSON.stringify({ apiVersion, kind, metadata: { name, namespace: 'guestbook' }, ...more });
  const [web, secret] = [
    objects('v1', 'Service', 'web', { spec: { ports: [{ port: 81 }] } }),
    objects('v1', 'Secret', 'web', { data: { password: 'bmV3' } }),
  ];
  const live = (group: string, kind: string, name: string, state: object | string) => ({
    group,
    kind,
    name,
    namespace: 'guestbook',
    liveState: typeof state === 'string' ? state : JSON.stringify(state),
  });
  const [, , , , liveService, liveSecret] = guestbookObjects;
  const cases: Record<string, Partial<messages.ApplicationServerSideDiffQuery>> = {
    nothing: {},
    'a secret in disguise': {
      liveResources: [live('', 'ConfigMap', 'web', liveSecret ?? {})],
      targetManifests: [secret],
    },
    'an object of somebody else': {
      liveResources: [
        live('', 'ConfigMap', 'someone-elses', {
          apiVersion: 'v1',
          kind: 'ConfigMap',
          metadata: { name: 'someone-elses', namespace: 'guestbook' },
        }),
      ],
      targetManifests: ['null'],
    },
    'another name': {
      liveResources: [live('', 'Service', 'other', liveService ?? {})],
      targetManifests: ['null'],
    },
    'another namespace': {
      liveResources: [{ ...live('', 'Service', 'web', liveService ?? {}), namespace: 'x' }],
      targetManifests: ['null'],
    },
    'another group': {
      liveResources: [live('x', 'Service', 'web', liveService ?? {})],
      targetManifests: ['null'],
    },
    'broken live state': { liveResources: [live('', 'Service', 'web', '{')], targetManifests: ['null'] },
    'broken manifest': { liveResources: [], targetManifests: [web, '{'] },
    'not an object': { liveResources: [], targetManifests: ['[]'] },
    'no kind': { liveResources: [], targetManifests: ['{}'] },
    'another project': { project: 'web' },
  };
  const steps = Object.entries(cases).flatMap(([name, query]) =>
    everybody(name, (client) => service(client).serverSideDiff({ appName: 'guestbook', ...query })),
  );
  await compareApplications(t, 'server-side-diff', { ...world, steps });
});
