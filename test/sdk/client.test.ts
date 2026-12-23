/** The client for the API: addresses, tokens, and waiting. */
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  type Application,
  type ApplicationWatchEvent,
  ArgoCdClient,
  type HealthStatusCode,
  RpcError,
  Status,
  type SyncStatusCode,
} from '../../src/index.ts';
import type { ApplicationService, ServerExtra, SessionService } from '../../src/rpc/index.ts';
import { startServer } from '../rpc/support.ts';

/** An application as it looks at some moment. */
const applicationIn = (
  sync: SyncStatusCode,
  health: HealthStatusCode,
  more: Partial<Application> = {},
): Application => ({
  metadata: { name: 'web', resourceVersion: '1' },
  spec: { project: 'default', destination: {} },
  status: { sync: { status: sync }, health: { status: health }, reconciledAt: '2026-01-01T00:00:10Z' },
  ...more,
});

/** A server with one application that goes through the given states. An error ends the stream. */
async function serveStates(
  t: TestContext,
  first: Application | RpcError,
  ...streams: (Application | RpcError | 'DELETED')[][]
): Promise<{ client: ArgoCdClient; versions: string[] }> {
  const versions: string[] = [];
  const service: Partial<ApplicationService<ServerExtra>> = {
    async get() {
      if (first instanceof RpcError) throw first;
      return first;
    },
    async *watch({ resourceVersion = '' }, call): AsyncIterable<ApplicationWatchEvent> {
      versions.push(resourceVersion);
      for (const state of streams.shift() ?? []) {
        if (state instanceof RpcError) throw state;
        if (state === 'DELETED') yield { type: 'DELETED', application: applicationIn('Synced', 'Healthy') };
        else yield { type: 'MODIFIED', application: state };
      }
      await new Promise((resolve) => call.signal.addEventListener('abort', resolve));
    },
  };
  const { address } = await startServer(t, {
    'application.ApplicationService': service as ApplicationService<ServerExtra>,
  });
  const client = new ArgoCdClient({ server: `http://${address}` });
  t.after(() => client.close());
  return { client, versions };
}

const operation = { sync: {} };
const operationState = {
  operation,
  phase: 'Succeeded',
  startedAt: '2026-01-01T00:00:00Z',
  finishedAt: '2026-01-01T00:00:20Z',
};

test('waits until an application is ready', async (t) => {
  const { sync, health } = applicationIn('Synced', 'Healthy').status ?? {};
  const ready = applicationIn('Synced', 'Healthy');
  const { client, versions } = await serveStates(t, applicationIn('OutOfSync', 'Missing'), [
    applicationIn('OutOfSync', 'Missing', { operation }),
    applicationIn('Synced', 'Healthy', { operation }),
    // The state is from before the end of the operation.
    applicationIn('Synced', 'Healthy', {
      status: { sync, health, operationState, reconciledAt: '2026-01-01T00:00:10Z' } as object,
    }),
    applicationIn('Synced', 'Progressing'),
    ready,
  ]);
  const { status } = await client.waitForApplication('web');
  assert.deepEqual([status?.sync?.status, status?.health?.status], ['Synced', 'Healthy']);
  assert.equal(status?.operationState, undefined);
  assert.deepEqual(versions, ['1']);
});

test('waits for less, or not at all', async (t) => {
  const { client, versions } = await serveStates(t, applicationIn('Synced', 'Degraded'));
  await client.waitForApplication({ name: 'web', project: 'default' }, { healthy: false });
  assert.deepEqual(versions, []);
});

test('goes on when a stream ends or the server is gone for a moment', async (t) => {
  const { client, versions } = await serveStates(
    t,
    applicationIn('OutOfSync', 'Healthy'),
    [new RpcError(Status.Unavailable, 'the server is shutting down')],
    [applicationIn('Synced', 'Healthy')],
  );
  await client.waitForApplication('web');
  assert.equal(versions.length, 2);
});

test('stops waiting', async (t) => {
  const pending = applicationIn('OutOfSync', 'Missing', {
    status: {
      sync: { status: 'OutOfSync' },
      operationState: { ...operationState, phase: 'Failed', message: 'no' },
    },
  } as object);
  const { client } = await serveStates(t, pending);
  await assert.rejects(client.waitForApplication('web', { timeoutMs: 50 }), {
    code: 'TIMEOUT',
    message: 'application web is not ready after 50 ms: OutOfSync, health unknown, Failed: no',
  });
  const reason = new Error('enough');
  const stop = new AbortController();
  const waiting = client.waitForApplication('web', { signal: stop.signal });
  setTimeout(() => stop.abort(reason), 50);
  await assert.rejects(waiting, { code: 'ABORTED', cause: reason });
  await assert.rejects(client.waitForApplication('web', { signal: AbortSignal.abort(reason) }), {
    code: 'ABORTED',
  });
});

test('says when an application is missing or deleted', async (t) => {
  const missing = await serveStates(t, new RpcError(Status.NotFound, 'not there'));
  await assert.rejects(missing.client.waitForApplication('web'), {
    code: 'NOT_FOUND',
    description: 'not there',
  });
  const deleted = await serveStates(t, applicationIn('OutOfSync', 'Missing'), ['DELETED']);
  await assert.rejects(deleted.client.waitForApplication('web'), {
    code: 'NOT_FOUND',
    message: 'application web was deleted',
  });
});

test('tokens, headers and paths', async (t) => {
  const seen: (string | undefined)[][] = [];
  const sessions: Partial<SessionService<ServerExtra>> = {
    async create({ username }) {
      return { token: `token of ${username}` };
    },
    async getUserInfo(_, { metadata }) {
      seen.push([metadata.get('token'), metadata.get('x-proxy')]);
      return {};
    },
  };
  const { address } = await startServer(t, {
    'session.SessionService': sessions as SessionService<ServerExtra>,
  });
  let count = 0;
  const client = new ArgoCdClient({
    server: `http://${address}`,
    headers: { 'x-proxy': 'yes' },
    token: async () => `${count++}`,
  });
  t.after(() => client.close());
  await client.sessions.getUserInfo({});
  await client.sessions.getUserInfo({});
  assert.equal(await client.login('me', 'secret'), 'token of me');
  await client.sessions.getUserInfo({});
  client.logout();
  await client.sessions.getUserInfo({});
  assert.deepEqual(seen, [
    ['0', 'yes'],
    ['1', 'yes'],
    ['token of me', 'yes'],
    [undefined, 'yes'],
  ]);
});

test('addresses that make no sense', () => {
  for (const server of [
    '',
    'ftp://example.com',
    'https://',
    'https://a b',
    'https://me@example.com',
    'https://a?b=c',
  ])
    assert.throws(() => new ArgoCdClient({ server }), { code: 'INVALID_ARGUMENT' }, server);
});
