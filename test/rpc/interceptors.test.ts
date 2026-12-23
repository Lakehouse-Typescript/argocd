import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import { ArgoError } from '../../src/errors.ts';
import type { JsonObject } from '../../src/json/index.ts';
import { createLogger } from '../../src/log.ts';
import { ServerCall } from '../../src/rpc/call.ts';
import { decode, encode } from '../../src/rpc/codec.ts';
import type { Interceptor } from '../../src/rpc/dispatch.ts';
import { logCalls, logRequests, requireClient, unescapeUrls } from '../../src/rpc/interceptors.ts';
import { Metadata } from '../../src/rpc/metadata.ts';
import { serviceTypes } from '../../src/rpc/schema.ts';
import { RpcError, Status, statusOf } from '../../src/rpc/status.ts';
import { goStatusCodes } from '../../src/server/errors.ts';
import { originalAnswers } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-rpc';

function callOf(path: string, request: JsonObject = {}, metadata: Record<string, string> = {}): ServerCall {
  const call = new ServerCall({
    method: { path, isClientStream: false, isServerStream: false },
    metadata: new Metadata(metadata),
    peer: { address: '10.0.0.1', port: 1234 },
    deadline: undefined,
    signal: new AbortController().signal,
  });
  call.request = request;
  return call;
}

test('escaped URLs in requests', async () => {
  const texts = ['https%3A%2F%2Fexample.com%2Fa+b.git', 'a%252Fb', 'plain', '', '%', '%zz', 'a%2', '%C3%B6'];
  const requests: [field: string, make: (text: string) => JsonObject][] = [
    ['repository.RepoQuery', (repo) => ({ repo, forceRefresh: false })],
    ['repository.RepoAppsQuery', (repo) => ({ repo })],
    ['repository.RepoAppDetailsQuery', (repoURL) => ({ source: { repoURL } })],
    ['repository.RepoUpdateRequest', (repo) => ({ repo: { repo } })],
    ['repocreds.RepoCredsQuery', (url) => ({ url })],
    ['repocreds.RepoCredsDeleteRequest', (url) => ({ url })],
    ['cluster.ClusterQuery', (value) => ({ server: value, id: { type: 'name', value } })],
    ['cluster.ClusterUpdateRequest', (value) => ({ id: { value } })],
    ['project.ProjectQuery', (name) => ({ name })],
  ];
  const cases = requests.flatMap(([type, make]) => [
    ...texts.map((text) => ({ type, message: make(text) })),
    { type, message: {} },
  ]);
  const methods = serviceTypes().flatMap((service) => service.methods);
  const inputs = cases.map(({ type, message }) => {
    const method = methods.find(({ request }) => request.id === type);
    assert.ok(method);
    return { method, bytes: encode(method.request, message) };
  });
  const calls = inputs.map(({ method, bytes }) => ({
    op: 'workaround',
    p: { type: method.request.id, data: bytes.toString('base64') },
  }));
  const answers = originalAnswers('rpc/unescape', calls, ORACLE);
  for (const [i, { method, bytes }] of inputs.entries()) {
    const call = callOf(method.path, decode(method.request, bytes));
    const answer = await unescapeUrls(call, async () => ({})).then(
      () => encode(method.request, call.request ?? {}).toString('base64'),
      (error: Error) => error.message,
    );
    const { result, error } = answers[i] ?? {};
    assert.equal(answer, error ?? result, JSON.stringify(cases[i]));
  }
});

// The cases of Test_UserAgentEnforcer, with the name of the real client.
test('versions of clients', async () => {
  const ask = (agent: string | undefined, constraint = '^1') =>
    requireClient(constraint)(
      callOf('/a/b', {}, agent === undefined ? {} : { 'user-agent': agent }),
      async () => ({ ok: true }),
    );
  for (const agent of [
    'argocd-client/1.0',
    'argocd-client/v1.4.0+cde040e grpc-go/1.15.0',
    'flux/3.0',
    '',
    undefined,
  ])
    assert.deepEqual(await ask(agent), { ok: true }, agent);
  assert.deepEqual(await ask('argocd-client/v1.0.0-rc1'), { ok: true });
  const refused: [agent: string, status: number, message: string][] = [
    [
      'argocd-client/3.0',
      Status.FailedPrecondition,
      'unsatisfied client version constraint: 3.0.0 does not have same major version as 1',
    ],
    ['grpc-go/1.15.0', Status.FailedPrecondition, 'unsatisfied client version constraint: ^1'],
    [
      'argocd-client/super',
      Status.InvalidArgument,
      'could not parse version from user-agent: argocd-client/super',
    ],
  ];
  for (const [agent, status, description] of refused)
    await assert.rejects(ask(agent), { status, description }, agent);
});

// The cases of Test_gitErrToGRPC and Test_kubeErrToGRPC.
test('errors of Kubernetes and Git', async () => {
  const kubernetes = (reason: string) => new KubernetesApiError(`it is ${reason}`, 400, reason);
  const cases: [error: Error, code: number, message: string][] = [
    [new ArgoError('INTERNAL', 'default error'), Status.Unknown, 'default error'],
    [new RpcError(Status.Unknown, 'grpc error'), Status.Unknown, 'grpc error'],
    [new ArgoError('INTERNAL', 'repository not found'), Status.NotFound, 'repository not found'],
    [
      new ArgoError('INTERNAL', 'wrapped status', { cause: new RpcError(Status.NotFound, 'Not found') }),
      Status.NotFound,
      'Not found',
    ],
    [new ArgoError('INTERNAL', 'wrapped', { cause: kubernetes('Conflict') }), Status.Aborted, 'wrapped'],
    ...(
      [
        ['Forbidden', Status.PermissionDenied],
        ['Unauthorized', Status.Unauthenticated],
        ['ServerTimeout', Status.Unavailable],
        ['Conflict', Status.Aborted],
        ['TooManyRequests', Status.ResourceExhausted],
      ] as const
    ).map(([reason, code]): [Error, number, string] => [kubernetes(reason), code, `it is ${reason}`]),
  ];
  for (const [error, code, message] of cases) {
    const thrown = await goStatusCodes(callOf('/a/b'), async () => {
      throw error;
    }).catch((mapped: unknown) => mapped);
    assert.deepEqual(statusOf(thrown), { code, message, details: [] });
  }
});

test('log lines', async () => {
  const lines: JsonObject[] = [];
  const logger = createLogger({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  const token = callOf('/account.AccountService/CreateToken', { name: 'create-token-name' });
  token.claims = { sub: 'admin', groups: ['expected-group-claim'] };
  await logRequests(logger)(token, async () => ({}));
  const secret = callOf('/session.SessionService/Create', { username: 'admin', password: 'secret' });
  await logRequests(logger)(secret, async () => ({}));
  assert.deepEqual(
    lines.splice(0).map(({ time: _, ...line }) => line),
    [
      {
        level: 'info',
        msg: 'received unary call /account.AccountService/CreateToken',
        'grpc.request.claims': { sub: 'admin' },
        'grpc.request.content': { name: 'create-token-name' },
      },
    ],
  );

  const refuse: Interceptor = async () => {
    throw new RpcError(Status.PermissionDenied, 'permission denied');
  };
  await assert.rejects(logCalls(logger)(token, () => refuse(token, async () => ({}))));
  const common = {
    protocol: 'grpc',
    'grpc.component': 'server',
    'grpc.service': 'account.AccountService',
    'grpc.method': 'CreateToken',
    'grpc.method_type': 'unary',
    'peer.address': '10.0.0.1:1234',
  };
  assert.deepEqual(
    lines.map(({ time: _, 'grpc.time_ms': ms, 'grpc.start_time': start, ...line }) => {
      assert.ok(Number(ms) < 1000 && Date.parse(String(start)) <= Date.now());
      return line;
    }),
    [
      { level: 'info', msg: 'started call', ...common },
      {
        level: 'warning',
        msg: 'finished call',
        ...common,
        'grpc.code': 'PermissionDenied',
        'grpc.error': 'rpc error: code = PermissionDenied desc = permission denied',
      },
    ],
  );
});
