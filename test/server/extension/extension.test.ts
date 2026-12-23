/** Proxy extensions: the services see the same requests, and clients the same answers, as with the original. */
import { once } from 'node:events';
import { connect } from 'node:net';
import { type TestContext, test } from 'node:test';
import { sleep } from '../../../src/async.ts';
import { accounts, application, passwords, project } from '../application/objects.ts';
import { cookieOf, type Step } from '../application/programs.ts';
import {
  type ApplicationScene,
  type ApplicationStep,
  compareApplications,
  type Places,
} from '../application/scene.ts';
import { exchange, startService } from './services.ts';

const NAME = 'Argocd-Application-Name';
const PROJECT = 'Argocd-Project-Name';

/** Headers for an application of the project `default`. */
const about = (name: string, projectName = 'default', namespace = 'argocd'): Record<string, string> => ({
  [NAME]: `${namespace}:${name}`,
  [PROJECT]: projectName,
});

async function world(t: TestContext): Promise<Omit<ApplicationScene, 'steps'>> {
  const [one, two] = [await startService(t, 'one'), await startService(t, 'two')];
  return {
    flags: ['--enable-proxy-extension', '--application-namespaces', 'team'],
    options: { applicationNamespaces: ['team'] },
    config: {
      ...accounts,
      'extension.config': `extensions:
- name: single
  backend:
    services:
    - url: <one>/ignored?x=1
      headers:
      - name: authorization
        value: Bearer $not.a.reference
      - name: X-Secret
        value: $extension.secret
      - name: Host
        value: other.example.com
- name: closed
  backend:
    services:
    - url: http://127.0.0.1:1
- name: strange
  backend:
    services:
    - url: ftp://127.0.0.1
- name: invalid-header
  backend:
    services:
    - url: <one>
      headers:
      - name: X-Lines
        value: $extension.lines
`,
      'extension.config.several': `services:
- url: <one>
  cluster:
    name: fake
- url: <two>
  cluster:
    server: https://two.example.com
`,
    },
    secret: { ...passwords, 'extension.secret': 'sesame\n', 'extension.lines': 'a\nX-More: b' },
    rbac: {
      'policy.csv': [
        'p, alice, applications, get, default/*, allow',
        'p, alice, extensions, invoke, single, allow',
        'p, bob, extensions, invoke, *, allow',
        'p, role:admin, extensions, invoke, *, allow',
      ].join('\n'),
      scopes: '[groups, sub]',
    },
    clusters: { two: 'https://two.example.com' },
    places: { '<one>': one, '<two>': two },
    objects: [
      project('default'),
      project('narrow', { destinations: [{ server: 'https://two.example.com', namespace: '*' }] }),
      application('guestbook'),
      application('by-name', { spec: { destination: { name: 'fake', namespace: 'guestbook' } } }),
      application('two', { spec: { destination: { server: 'https://two.example.com', namespace: 'x' } } }),
      application('narrow', { spec: { project: 'narrow' } }),
      application('lost', { spec: { destination: { server: 'https://unknown.example.com' } } }),
      application('both', { spec: { destination: { server: '<cluster>', name: 'fake' } } }),
      application('orphan', { spec: { project: 'gone' } }),
      application('abroad', { metadata: { namespace: 'team' } }),
    ],
  };
}

test('calling extensions', async (t) => {
  const users = ['admin:login', 'alice:login', 'bob:login'] as const;
  const forAll = (step: Step): Step[] => users.map((cookie) => ({ ...step, cookie }));
  const call = (path: string, headers = about('guestbook'), more: Partial<Step> = {}): Step => ({
    cookie: 'admin:login',
    path,
    headers,
    ...more,
  });
  await compareApplications(t, 'extensions', {
    ...(await world(t)),
    steps: [
      { path: '/extensions/single/', headers: about('guestbook') },
      { as: 'admin:login', path: '/extensions/single/', headers: about('guestbook') },
      ...forAll(call('/extensions/single/api/items?a=1&b=2')),
      ...forAll(call('/extensions/several/api')),
      ...forAll(call('/extensions/unknown/api')),
      ...forAll(call('/extensions/single/', about('abroad', 'default', 'team'))),
      ...forAll(call('/extensions/single/', about('missing'))),
      call('/extensions'),
      call('/extensions/'),
      call('/extensions//single'),
      call('/extensions/single'),
      call('/extensions/single?a=b'),
      call('/extensions/single/../several/'),
      call('/extensions/single/%2e%2e/a%2Fb/%20%C3%A4%FF(!)*;x=1'),
      call('/extensions/single%2Fa'),
      call('/extensions/single/a?x=%zz&y=1;z=2&ok=2'),
      call('/extensions/single/a?'),
      call('/extensions/several/', about('by-name')),
      call('/extensions/several/', about('two')),
      call('/extensions/several/', about('both')),
      call('/extensions/single/', about('both')),
      call('/extensions/single/', about('narrow', 'narrow')),
      call('/extensions/single/', about('narrow')),
      call('/extensions/single/', about('lost')),
      call('/extensions/single/', about('orphan', 'gone')),
      call('/extensions/closed/'),
      call('/extensions/strange/'),
      call('/extensions/invalid-header/'),
      // Wrong headers.
      call('/extensions/single/', {}),
      call('/extensions/single/', { [NAME]: 'argocd:guestbook' }),
      call('/extensions/single/', { [PROJECT]: 'default' }),
      call('/extensions/single/', { [NAME]: 'guestbook', [PROJECT]: 'default' }),
      call('/extensions/single/', { [NAME]: 'a:b:c', [PROJECT]: 'default' }),
      call('/extensions/single/', { [NAME]: ':guestbook', [PROJECT]: 'default' }),
      call('/extensions/single/', { [NAME]: 'argocd:', [PROJECT]: 'default' }),
      call('/extensions/single/', { [NAME]: 'argo cd:guestbook', [PROJECT]: 'default' }),
      call('/extensions/single/', about('guestbook', '../x')),
      // Headers that the service must not get as they are.
      call('/extensions/single/', {
        ...about('guestbook'),
        Authorization: 'Bearer mine',
        Forwarded: 'for=1.2.3.4',
        'X-Forwarded-For': '1.2.3.4',
        'X-Forwarded-Proto': 'https',
        'X-Secret': 'mine',
        'Argocd-User-Id': 'forged',
        'Argocd-Username': 'forged',
        'Argocd-User-Groups': 'forged',
        'Argocd-Namespace': 'forged',
        'Argocd-Target-Cluster-Name': 'forged',
        'Argocd-Target-Cluster-Url': 'forged',
        Connection: 'close, X-Hop',
        'X-Hop': '1',
        TE: 'gzip',
        'User-Agent': 'test',
      }),
      call('/extensions/single/', {
        ...about('guestbook'),
        // The second values have not been checked.
        ...({ [NAME]: ['argocd:guestbook', 'argocd:other'], [PROJECT]: ['default', 'other'] } as object),
        ...({ 'X-Two': ['a', 'b'] } as object),
      }),
      // Methods and bodies.
      call('/extensions/single/', undefined, { method: 'POST', body: { a: 'ä' } }),
      call('/extensions/single/', undefined, { method: 'POST' }),
      call('/extensions/single/', undefined, { method: 'PUT', body: 'x'.repeat(100_000) }),
      call('/extensions/single/', undefined, { method: 'DELETE' }),
      call('/extensions/single/', undefined, { method: 'HEAD' }),
      call('/extensions/single/', undefined, { method: 'GET', body: 'a body' }),
      // Answers.
      call('/extensions/single/broken'),
      call('/extensions/single/parts'),
      call('/extensions/single/gzip'),
      call('/extensions/single/empty'),
    ],
  });
});

test('answers with all headers, and other protocols', async (t) => {
  const headers = { cookie: cookieOf('admin:login'), ...about('guestbook') };
  const full =
    (path: string, more: Parameters<typeof exchange>[1] = { path }) =>
    async (_: unknown, places: Places): Promise<object> => ({
      ...(await exchange(places['<server>'] ?? '', {
        ...more,
        path: `/extensions/single${path}`,
        headers: { ...headers, ...more.headers },
      })),
    });
  /** Asks for another protocol and says something. */
  const talk =
    (path: string, upgrade = 'websocket') =>
    async (_: unknown, places: Places): Promise<unknown> => {
      const { hostname, port, host } = new URL(places['<server>'] ?? '');
      const socket = connect(Number(port), hostname);
      let text = '';
      socket.on('data', (chunk: Buffer) => {
        // What is sent before the answer gets lost in the original.
        if (text === '' && chunk.includes(' 101 ')) socket.write('hello');
        text += chunk.toString('latin1');
        if (text.includes('HELLO')) socket.write('bye');
      });
      const lines = Object.entries({ host, ...headers, upgrade, connection: 'Upgrade' });
      socket.write(
        `GET /extensions/single${path} HTTP/1.1\r\n${lines.map(([key, value]) => `${key}: ${value}\r\n`).join('')}sec-websocket-key: dGVzdA==\r\n\r\n`,
      );
      const timer = setTimeout(() => socket.destroy(), 1500);
      await once(socket, 'close');
      clearTimeout(timer);
      const [head = '', ...rest] = text.split('\r\n\r\n');
      const [status, ...fields] = head.toLowerCase().split('\r\n');
      return [status, fields.filter((field) => !/^(?:date|connection):/.test(field)).sort(), rest];
    };
  const step = (path: string, call: NonNullable<ApplicationStep['call']>): ApplicationStep => ({
    path,
    call,
  });
  await compareApplications(t, 'extensions-raw', {
    ...(await world(t)),
    steps: [
      // The original does not wait for the access policies when it starts.
      step('start', () => sleep(500)),
      step('headers', full('/headers')),
      step('empty', full('/empty')),
      step('broken', full('/broken')),
      step('chunks', full('/', { path: '', method: 'POST', parts: ['one', 'two'] })),
      step(
        'chunks in GET',
        full('/', { path: '', parts: ['one', 'two'], headers: { 'transfer-encoding': 'chunked' } }),
      ),
      step('refused', full('/refused', { path: '', method: 'POST', parts: [Buffer.alloc(100_000)] })),
      step('talk', talk('/')),
      step('talk refused', talk('/refused')),
      step('talk other', talk('/other')),
    ],
  });
});
