/** The REST gateway answers like the original's. See test/fixtures/rpc/README.md. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { decode } from '../../src/rpc/codec.ts';
import {
  type MessageType,
  type MethodType,
  messageType,
  methodType,
  type Route,
} from '../../src/rpc/schema.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import {
  EMPTY_MESSAGE,
  type Reply,
  type RestCase,
  type RestResult,
  RestStub,
  requestText,
  restMethods,
  wire,
} from './rest-support.ts';

const ORACLE = '/opt/oracle/bin/oracle-rpc';

const stub = new RestStub();
after(() => stub.close());

interface OriginalResult {
  status: number;
  headers: [string, string][];
  body: string;
  call?: { path: string; messages: string[]; metadata: Record<string, string[]> };
}

/** Headers that say how the body is sent, and the time. */
const IGNORED = [
  'date',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'content-encoding',
];

/** What the two results must have in common. */
function comparable({ status, headers, body, call }: RestResult): object {
  const isGzip = headers.some(([name, value]) => name === 'content-encoding' && value === 'gzip');
  const text = (isGzip && body.length > 0 ? gunzipSync(body) : body).toString();
  const kept = headers.filter(([name]) => !IGNORED.includes(name));
  return {
    status,
    headers: kept.map(([name, value]) => `${name}: ${value}`).sort(),
    text,
    call: call && {
      path: call.path,
      messages: call.messages,
      metadata: Object.fromEntries(
        Object.entries(call.metadata)
          .filter(([name]) => !isFromConnection(name))
          .sort(),
      ),
    },
  };
}

/** Metadata that the original's gateway only gets from its connection to the gRPC server. */
const isFromConnection = (name: string): boolean =>
  [':authority', 'user-agent', 'content-type', 'grpc-accept-encoding'].includes(name);

/** Compares our answers with the original's. */
async function compare(name: string, cases: readonly RestCase[]): Promise<void> {
  const calls = cases.map((one) => ({
    op: 'rest',
    p: {
      request: requestText(one),
      gzip: one.gzip === true,
      rootPath: one.rootPath ?? '',
      secure: one.secure === true,
      redirect: one.redirect === true,
      reply: one.reply ?? EMPTY_MESSAGE,
    },
  }));
  const answers = originalAnswers(`rpc/${name}`, calls, ORACLE);
  for (const [i, one] of cases.entries()) {
    const { result, error } = answers[i]!;
    assert.equal(error, undefined, `${one.method} ${one.target} ${one.body}`);
    const original = result as OriginalResult;
    const called = original.call && methodType(original.call.path);
    // A request that cannot be encoded still opens a stream.
    const isRefused = called?.isClientStream === false || original.status === 400;
    const isEmpty = isRefused && original.call?.messages.length === 0;
    const type = isEmpty ? undefined : called?.request;
    const expected = comparable({
      ...original,
      body: Buffer.from(original.body, 'base64'),
      call: type &&
        original.call && {
          ...original.call,
          messages: original.call.messages.map((message) => decode(type, Buffer.from(message, 'base64'))),
        },
    });
    const actual = comparable(await stub.ask(one));
    assert.deepEqual(actual, expected, `${one.method} ${one.target} ${one.body ?? ''}`);
  }
}

const JSON_BODY = { 'Content-Type': 'application/json' };

/** A URL for a route with values that are safe in a path. */
const urlOf = ({ path }: Route, value = 'x'): string => path.replace(/\{[^}]*\}/g, value);

const method = (path: string): MethodType => {
  const found = methodType(path);
  assert.ok(found);
  return found;
};

/** Random messages of a type from the original: the bytes and the JSON. */
function randomMessages(
  name: string,
  types: readonly MessageType[],
  count: number,
): { wire: string; json: string }[][] {
  const calls = types.flatMap(({ id }) =>
    Array.from({ length: count }, (_, i) => ({ op: 'random', p: { type: id, seed: SEED * 1000 + i } })),
  );
  const answers = originalAnswers(`rpc/${name}`, calls, ORACLE).map(
    ({ result }) => result as { wire: string; json: string },
  );
  return types.map((_, i) => answers.slice(i * count, (i + 1) * count));
}

test('every route: request and response', async () => {
  const methods = restMethods();
  const responses = randomMessages(
    'rest-responses',
    methods.map(({ response }) => response),
    2,
  );
  const requests = randomMessages(
    'rest-requests',
    methods.map(({ request }) => request),
    2,
  );
  const cases = methods.flatMap((one, i) =>
    one.routes.flatMap((route) =>
      [0, 1].map((n): RestCase => {
        const message = parseJson(requests[i]?.[n]?.json ?? '{}') as Record<string, unknown>;
        const body = route.body === '*' ? message : route.body === '' ? undefined : message[route.body];
        return {
          method: route.verb,
          target: urlOf(route, `v${n}`).replace('/token/v', '/token/'),
          ...(route.verb !== 'GET' && {
            headers: JSON_BODY,
            body: body === undefined ? '' : stringifyJson(body),
          }),
          reply: {
            // Random texts are not possible as cookies.
            messages:
              one.response.id === 'session.SessionResponse'
                ? [wire(one, { token: 'a.b.c' })]
                : (responses[i] ?? [])
                    .map((message) => message.wire)
                    .slice(n, one.isServerStream ? 2 : n + 1),
          },
        };
      }),
    ),
  );
  await compare('rest-routes', cases);
});

test('errors of the service', async () => {
  const details = [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: 'CgNhYmM=' }];
  const targets = [
    '/api/version',
    '/api/v1/applications?name=x',
    '/api/v1/stream/applications',
    '/api/v1/projects',
  ];
  const replies: Reply[] = [
    ...Array.from({ length: 17 }, (_, code) => ({ code: code + 1, message: `code ${code + 1}` })),
    { code: 5, message: '' },
    { code: 5, message: '<a href="x">größe</a> %41\n"quoted"', details },
    { code: 7, message: 'after a header', headers: { 'renew-token': 'abc', other: 'x' } },
    { code: 200, message: 'unknown code' },
  ];
  await compare(
    'rest-errors',
    replies.flatMap((reply) =>
      targets.flatMap((target) =>
        [{}, { Accept: 'text/event-stream' }].map(
          (headers): RestCase => ({ method: 'GET', target, headers, reply }),
        ),
      ),
    ),
  );
});

const get = (target: string, rest: Partial<RestCase> = {}): RestCase => ({ method: 'GET', target, ...rest });

const EMPTY_VALUES: Readonly<Record<string, unknown>> = { bool: false, string: '' };

/** A message with only the fields that must be there. */
const emptyReply = (one: MethodType): Reply => {
  const required = one.response.fields.filter(({ isRequired }) => isRequired);
  return {
    messages: [
      wire(
        one,
        Object.fromEntries(required.map(({ name, type }) => [name, EMPTY_VALUES[type.kind] ?? null])),
      ),
    ],
  };
};

/** For requests without fields. */
const EMPTY_FIELDS = [{ protoName: 'none', type: { kind: 'string', message: undefined } }];

test('query parameters', async () => {
  const random = new Random(SEED);
  const values = {
    string: ['', 'a', 'a%20b', 'gr%C3%B6%C3%9Fe', '%ff', 'a+b', 'a%2Bb', '%zz', '%', 'a;b', 'a=b', '%22%3C'],
    bool: ['true', 'false', 'T', '1', '0', 'yes', '', 'TRUE', 'tRUE'],
    int32: [
      '0',
      '-1',
      '2147483647',
      '2147483648',
      '0x1F',
      '0b11',
      '017',
      '1_000',
      '1__0',
      'x',
      '',
      '%2B5',
      '1.0',
    ],
    int64: [
      '9223372036854775807',
      '9223372036854775808',
      '-9223372036854775808',
      '12',
      '0o17',
      '9007199254740993',
    ],
  };
  // Bytes that are not UTF-8 look different in messages about wrong numbers.
  const all = Object.values(values)
    .flat()
    .filter((value) => value !== '%ff');
  const cases = restMethods().flatMap((one) =>
    one.routes.flatMap((route) => {
      const names = [...one.request.fields, ...EMPTY_FIELDS].flatMap(({ protoName, type }) => [
        protoName,
        ...(type.kind === 'message' && type.message !== undefined
          ? type.message.fields.map((inner) => `${protoName}.${inner.protoName}`)
          : []),
      ]);
      const others = [
        'unknown',
        'a.b',
        // For optional texts the original drops the connection, because its handler panics.
        ...(one.request.fields[0]?.type.isPointer === false ? [`${names[0]}.x`] : []),
        `${names[0]}[key]`,
        `${names[0]}[`,
        `${names[0]}%5B%5D`,
        'x',
      ];
      return Array.from({ length: 6 }, (): RestCase => {
        const name = random.chance(0.85) ? random.pick(names) : random.pick(others);
        const field = one.request.fields.find(({ protoName }) => name === protoName);
        const kind = (field?.type.item ?? field?.type)?.kind;
        const fitting =
          kind === 'bool' || kind === 'int32' || kind === 'int64' ? values[kind] : values.string;
        const count = random.chance(0.2) ? 2 : 1;
        const pairs = Array.from(
          { length: count },
          () => `${name}=${random.pick(random.chance(0.9) ? fitting : all)}`,
        );
        // The original reads the parameters in random order, so all others must be free of errors.
        for (const other of one.request.fields)
          if (other.type.kind === 'string' && !name.startsWith(other.protoName) && random.chance(0.3))
            pairs.splice(random.int(2), 0, `${other.protoName}=${random.pick(['a', '', 'a+b', '%C3%B6'])}`);
        return {
          method: route.verb,
          target: `${urlOf(route, '1')}?${pairs.join('&')}`,
          reply: emptyReply(one),
          ...(route.verb !== 'GET' && { headers: JSON_BODY, body: '{}' }),
        };
      });
    }),
  );
  await compare('rest-query', [
    ...cases,
    ...['?', '?&', '?&&name=a', '?name', '?name=a&name=b', '?projects=a&projects=b', '?name=a?b'].map(
      (query) => get(`/api/v1/applications${query}`),
    ),
  ]);
});

test('paths', async () => {
  const paths = [
    '/api',
    '/api/',
    '/api/v1',
    '/api/version',
    '/api/version/',
    '/api/Version',
    '/api/versio%6E',
    '//api/version',
    '/api//version',
    '/api/./version',
    '/api/../api/version',
    '/api/version?x=%zz',
    '/api/v1/applications/a%2Fb',
    '/api/v1/applications/',
    '/api/v1/applications//events',
    '/api/v1/applications/a:b',
    '/api/v1/applications/:b',
    '/api/v1/applications/a:',
    '/api/v1/applications/a:b:',
    '/api/v1/applications/a%3Ab',
    '/api/v1/applications/%C3%B6',
    '/api/v1/applications/a+b%20c',
    '/api/v1/applications/%ff',
    '/api/v1/applications/a?name=b',
    '/api/v1/applications/a?name.x=b',
    '/api/v1/applications/a?project=p&refresh=hard',
    '/api/v1/account/can-i/applications/get',
    '/api/v1/account/can-i/applications/get/',
    '/api/v1/account/can-i/a/b/c/d',
    '/api/v1/account/can-i/a/b/c%2Fd',
    '/api/v1/account/can-i/a',
    '/api/v1/repositories/https%3A%2F%2Fexample.com%2Fa%20b.git',
    '/api/v1/repositories/https:%2F%2Fexample.com/apps',
    '/api/v1/repositories/plain',
    '/api/v1/repositories/a%2Bb+c',
    '/api/v1/clusters/in-cluster?id.type=name',
    '/api/v1/clusters/https%3A%2F%2F10.0.0.1%3A6443',
    '/api/v1/clusters/https%3A%2F%2F10.0.0.1%3A6443/',
    '/api/v1/repocreds/x%2Fy',
    '/api/v1/write-repocreds/x%2Fy',
    '/settings/clusters/a',
    '/api/webhook',
    '/api/webhook/',
    '/terminal',
    '/terminal/x',
    '/extensions',
    '/extensions?a=b',
    '/extensions/a/b',
    '/a/../b',
    '/',
    '/index.html',
    '/a%2F..%2Fb',
    '/.',
    '/..',
    '/a/..',
    '/a/.',
    '/a/./',
    '/healthz/',
    '/api/v1/unknown',
  ];
  const verbs = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
  const reply = { messages: [''] };
  await compare('rest-paths', [
    ...paths.map((target) => get(target, { reply })),
    ...verbs.flatMap((method) =>
      [
        '/api/version',
        '/api/v1/applications',
        '/api/v1/applications/a',
        '/api/none',
        '/api//version',
      ].flatMap((target) => [
        { method, target, headers: JSON_BODY, body: '{}', reply },
        { method, target, headers: { 'Content-Type': 'text/plain' }, body: 'x', reply },
        { method, target, reply },
      ]),
    ),
    ...['argo-cd', '/argo-cd/', 'a/b'].flatMap((rootPath) =>
      [
        '/argo-cd',
        '/argo-cd/',
        '/argo-cd/api/version',
        '/argo-cd//api/version',
        '/api/version',
        '/a/b/api/version?x=1',
        '/',
        '/argo-cd/api/v1/repositories/a%2Fb',
        '/argo-cd/terminal',
      ].map((target) => get(target, { rootPath, reply })),
    ),
    ...['', 'argo-cd'].flatMap((rootPath) =>
      ['/', '/a/b?c=d&e', '/argo-cd/x', '/argo-cd/api/v1/applications?name=%2F'].flatMap((target) =>
        ['GET', 'POST', 'HEAD'].map((method): RestCase => ({ method, target, rootPath, redirect: true })),
      ),
    ),
  ]);
});

test('request bodies', async () => {
  const bodies = [
    '',
    ' ',
    'null',
    '{}',
    '[]',
    '"x"',
    '1',
    '{',
    '{"name":',
    '{"name":1}',
    '{"NAME":"x"}',
    '{"name":"x"} trailing',
    '{"name":"x",}',
    '{"unknown":{"a":[1,2]}}',
    '{"name":"x","name":"y"}',
    '\u00ef\u00bb\u00bf{}',
    '{"dryRun":"true"}',
    '{"dryRun":true,"prune":null}',
    '{"revision":"a","manifests":["a",null]}',
    '{"resources":[{"kind":"Pod","name":"x"}]}',
    '{"__proto__":{"name":"x"}}',
    '{"syncOptions":{"items":["a"]}}',
    '{"infos":[{"name":"a","value":"b"}]}',
  ];
  const targets = [
    '/api/v1/applications/a/sync',
    '/api/v1/applications',
    '/api/v1/session',
    '/api/v1/applications/manifestsWithFiles',
  ];
  await compare('rest-bodies', [
    ...targets.flatMap((target) =>
      bodies
        // Here we read all messages before the call starts, so the service does not see those before an error.
        .filter((body) => !(target.endsWith('Files') && body.endsWith('trailing')))
        .map(
          (body): RestCase => ({
            method: 'POST',
            target,
            headers: JSON_BODY,
            body,
          }),
        ),
    ),
    {
      method: 'PUT',
      target: '/api/v1/applications/a/spec?validate=false',
      headers: JSON_BODY,
      body: '{"project":"p"}',
    },
    {
      method: 'PATCH',
      target: '/api/v1/applications/a',
      headers: JSON_BODY,
      body: '{"patch":"[]","name":"b"}',
    },
  ]);
});

test('metadata, time limits and cookies', async () => {
  const session = method('/session.SessionService/Create');
  const version = method('/version.VersionService/Version');
  const headers: Record<string, string>[] = [
    {
      Authorization: 'Bearer a.b.c',
      Cookie: 'argocd.token=x; other=y',
      'User-Agent': 'test/1',
      Accept: 'text/html',
    },
    {
      'Grpc-Metadata-Token': 'abc',
      'grpc-metadata-X-Y': '1',
      'Grpc-Metadata-Content-Type': 'x',
      'X-Other': 'dropped',
    },
    {
      'X-Forwarded-For': '10.0.0.1',
      'X-Forwarded-Host': 'argocd.example.com',
      Referer: 'https://example.com/',
      Origin: 'null',
    },
    { 'Grpc-Timeout': '10S' },
    { 'Grpc-Timeout': 'x' },
    { 'Grpc-Timeout': '10' },
    { 'Grpc-Timeout': '10d' },
  ];
  await compare('rest-headers', [
    ...headers.map((one) =>
      get('/api/version', {
        headers: one,
        reply: { messages: [''], headers: { a: 'b', 'renew-token': 'new' } },
      }),
    ),
    ...[true, false].flatMap((secure) =>
      ['', '/argo-cd/'].map(
        (rootPath): RestCase => ({
          method: 'POST',
          target: rootPath === '' ? '/api/v1/session' : '/argo-cd/api/v1/session',
          rootPath,
          secure,
          headers: JSON_BODY,
          body: '{}',
          reply: { messages: [wire(session, { token: 'x'.repeat(secure ? 9000 : 100) })] },
        }),
      ),
    ),
    ...['gzip', 'br, gzip', 'br', 'gzip;q=0'].flatMap((encoding) =>
      ['/api/version'].map((target) =>
        get(target, {
          gzip: true,
          headers: { 'Accept-Encoding': encoding },
          reply: { messages: [wire(version, { Version: 'v1' })] },
        }),
      ),
    ),
  ]);
});

test('selected fields, event streams and logs', async () => {
  const [lists = [], resources = [], projects = [], events = [], sets = [], trees = [], logs = []] =
    randomMessages(
      'rest-messages',
      [
        'v1alpha1.ApplicationList',
        'application.ManagedResourcesResponse',
        'v1alpha1.AppProjectList',
        'v1alpha1.ApplicationWatchEvent',
        'v1alpha1.ApplicationSetWatchEvent',
        'v1alpha1.ApplicationTree',
        'application.LogEntry',
      ].map(messageType),
      6,
    );
  const wires = (messages: readonly { wire: string }[]): Reply => ({
    messages: messages.map((message) => message.wire),
  });
  const twice = (messages: readonly { wire: string }[]): Reply =>
    wires(messages.flatMap((message) => [message, message]));
  const log = method('/application.ApplicationService/PodLogs');
  const entries = [
    { content: 'one' },
    { content: '' },
    { content: 'größe' },
    { last: true },
    { content: 'too late' },
  ];
  const lines: Reply = {
    messages: entries.map((entry) =>
      wire(log, {
        podName: 'p',
        timeStamp: null,
        timeStampStr: '',
        content: '',
        ...entry,
        last: entry.last === true,
      }),
    ),
  };
  const events2 = { Accept: 'text/event-stream' };
  const masks = [
    'items.metadata.name,items.spec',
    '-items.spec,items.status',
    'items.metadata',
    '-',
    'items',
    'metadata',
    '-metadata',
    'items.metadata.name,items.metadata.annotations,items.metadata.labels,items.spec.source,items.spec.sources,items.spec.destination,items.operation.sync,items.status.sync.status,items.status.health,items.status.summary',
    'items.metadata.creationTimestamp,items.metadata.deletionTimestamp,items.spec.syncPolicy,items.spec.sourceHydrator,items.status.sourceHydrator',
    'items.status.operationState.phase,items.status.operationState.startedAt,items.status.operationState.finishedAt,items.status.operationState.operation.sync,items.status.resources',
    '-items.spec.source,items.status.operationState.phase',
    'items.targetState,items.kind',
    'items.spec.roles.name',
    'nothing',
    ',',
    'items.m',
  ];
  const streamed = [
    '',
    'result.application.metadata.name',
    '-result.application.spec',
    'error',
    'result.type,result.applicationSet.metadata',
  ];
  await compare('rest-fields', [
    ...['', ...masks].flatMap((mask) => [
      ...lists.map((list) => get(`/api/v1/applications?fields=${mask}`, { reply: wires([list]) })),
      ...resources
        .slice(0, 3)
        .map((list) =>
          get(`/api/v1/applications/a/managed-resources?fields=${mask}`, { reply: wires([list]) }),
        ),
      ...projects.slice(0, 3).map((list) => get(`/api/v1/projects?fields=${mask}`, { reply: wires([list]) })),
    ]),
    ...streamed.flatMap((mask) =>
      [{}, events2].flatMap((headers) => [
        get(`/api/v1/stream/applications?fields=${mask}`, { headers, reply: twice(events) }),
        get(`/api/v1/stream/applications?fields=${mask}`, {
          headers,
          reply: { ...wires(events), code: 7, message: 'denied' },
        }),
        get(`/api/v1/stream/applicationsets?fields=${mask}`, { headers, reply: twice(sets) }),
        get(`/api/v1/stream/applications/a/resource-tree?fields=${mask}`, {
          headers,
          reply: twice(trees.slice(0, 3)),
        }),
        get(`/api/v1/applications/a/logs?fields=${mask}`, { headers, reply: twice(logs) }),
      ]),
    ),
    get('/api/v1/stream/applications', { headers: events2, reply: {} }),
    get('/api/v1/stream/applications', { reply: {} }),
    ...[
      'namespace=ns&podName=pod&container=main',
      'namespace=ns&resourceName=a.b-c&container=main',
      'namespace=NS&podName=pod&container=main',
      'namespace=ns&podName=a.b&container=main',
      'podName=pod',
      'namespace=ns&podName=pod&container=%22x',
    ].flatMap((query) =>
      ['/api/v1/applications/a/logs', '/api/v1/applications/a/pods/p/logs'].map((path) =>
        get(`${path}?download=true&${query}`, { reply: lines }),
      ),
    ),
    get('/api/v1/applications/a/logs?download=true', { reply: { code: 5, message: 'no such pod' } }),
  ]);
});
