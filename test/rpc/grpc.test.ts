import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import type { RepoService } from '../../src/repo/types.ts';
import type { RpcClient } from '../../src/rpc/client.ts';
import type { AppStreamRequest } from '../../src/rpc/messages.ts';
import type { RepoServerService, ServerExtra, VersionService } from '../../src/rpc/services.ts';
import { RpcError, Status } from '../../src/rpc/status.ts';
import { collect, partly, startClient, startServer, streamOf, until } from './support.ts';

const VERSION = 'version.VersionService';
const PLUGIN = 'plugin.ConfigManagementPluginService';
const APPLICATION = 'application.ApplicationService';

const entry = (content: string) => ({
  content,
  timeStamp: '2026-01-02T03:04:05Z',
  last: false,
  timeStampStr: '',
  podName: 'guestbook-1',
});

const versionOf = (client: RpcClient) => client.service(VERSION).version();

for (const grpcWeb of [false, true]) {
  const kind = grpcWeb ? 'gRPC-Web' : 'gRPC';

  test(`${kind}: a call with metadata in both directions`, async (t) => {
    const seen: unknown[] = [];
    const { address } = await startServer(t, {
      [VERSION]: {
        async version(call) {
          seen.push(call.metadata.get('x-test'), call.metadata.get('token'), call.peer.address);
          seen.push(Math.round(((call.deadline ?? 0) - Date.now()) / 1000));
          call.headers.set('x-head', 'one');
          call.trailers.set('x-trail', 'two');
          return { Version: 'v1' };
        },
      },
    });
    const client = startClient(t, address, { metadata: () => ({ token: 'abc' }), grpcWeb });
    const received: unknown[] = [];
    const answer = await client.service(VERSION).version({
      timeoutMs: 60_000,
      metadata: { 'x-test': 'yes' },
      onHeader: (metadata) => received.push(metadata.get('x-head')),
      onTrailer: (metadata) => received.push(metadata.get('x-trail')),
    });
    assert.deepEqual(answer, { Version: 'v1' });
    assert.deepEqual(seen, ['yes', 'abc', '127.0.0.1', 60]);
    assert.deepEqual(received, ['one', 'two']);
  });

  test(`${kind}: errors keep status, message and details`, async (t) => {
    let error: unknown;
    const { address } = await startServer(t, {
      [VERSION]: {
        async version() {
          throw error;
        },
      },
    });
    const client = startClient(t, address, { grpcWeb });
    const failure = async (thrown: unknown): Promise<unknown[]> => {
      error = thrown;
      try {
        await versionOf(client);
      } catch (caught) {
        assert(caught instanceof RpcError);
        return [caught.status, caught.description];
      }
      return assert.fail('the call must fail');
    };
    assert.deepEqual(await failure(new ArgoError('NOT_FOUND', 'app "x" not found')), [
      5,
      'app "x" not found',
    ]);
    const text = 'rät\n100% \u{1F600}\u0000 \t end';
    assert.deepEqual(await failure(new RpcError(Status.DataLoss, text)), [15, text]);
    const inner = new RpcError(Status.PermissionDenied, 'permission denied');
    const outer = new ArgoError('INTERNAL', `cannot sync: ${inner.message}`, { cause: inner });
    const message = 'cannot sync: rpc error: code = PermissionDenied desc = permission denied';
    assert.deepEqual(await failure(outer), [7, message]);
    assert.deepEqual(await failure(new TypeError('x is not a function')), [13, 'x is not a function']);
    assert.deepEqual(await failure(new ArgoError('GIT_FAILED', 'exit 128')), [2, 'exit 128']);
    const long = 'x'.repeat(64_000);
    assert.deepEqual(await failure(new RpcError(Status.Internal, `${long}yz`)), [13, long]);

    const details = [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: Buffer.from('\n\x01x') }];
    error = new RpcError(Status.NotFound, 'none', { details });
    await assert.rejects(versionOf(client), (caught) => {
      assert(caught instanceof RpcError);
      assert.deepEqual(
        caught.details.map(({ typeUrl, value }) => ({ typeUrl, value: Buffer.from(value) })),
        details,
      );
      return true;
    });
  });

  test(`${kind}: a stream of responses`, async (t) => {
    const { address } = await startServer(t, {
      [APPLICATION]: partly(APPLICATION, {
        async *podLogs({ tailLines = 0 }) {
          for (let i = 0; i < tailLines; i++) yield entry(`line ${i}`);
          if (tailLines === 3) throw new ArgoError('NOT_FOUND', 'the pod is gone');
        },
      }),
    });
    const logs = startClient(t, address, { grpcWeb }).service(APPLICATION);
    const lines = await collect(logs.podLogs({ name: 'guestbook', tailLines: 1000 }));
    assert.equal(lines.length, 1000);
    assert.equal(lines[999]?.content, 'line 999');
    assert.deepEqual(await collect(logs.podLogs({ name: 'guestbook', tailLines: 0 })), []);
    const received: unknown[] = [];
    await assert.rejects(async () => {
      for await (const { content } of logs.podLogs({ name: 'guestbook', tailLines: 3 }))
        received.push(content);
    }, /code = NotFound desc = the pod is gone/);
    assert.deepEqual(received, ['line 0', 'line 1', 'line 2']);
  });

  test(`${kind}: a reader that stops ends the service, and a slow one slows it down`, async (t) => {
    let sent = 0;
    let isEnded = false;
    let isAborted = false;
    const { address } = await startServer(t, {
      [APPLICATION]: partly(APPLICATION, {
        async *podLogs(_query, { signal }) {
          signal.addEventListener('abort', () => {
            isAborted = true;
          });
          try {
            for (; ; sent++) yield entry('x'.repeat(10_000));
          } finally {
            isEnded = true;
          }
        },
      }),
    });
    const stream = startClient(t, address, { grpcWeb }).service(APPLICATION).podLogs({ name: 'guestbook' });
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    let before = -1;
    await until(() => {
      const isStill = before === sent;
      before = sent;
      return isStill;
    }, 'the server waits for the reader');
    assert(sent < 5000, `${sent} messages were sent to a client that does not read`);
    await iterator.return?.();
    await until(() => isEnded && isAborted, 'the service has ended');
  });

  test(`${kind}: a stream of requests`, async (t) => {
    let isSourceEnded = false;
    const { address } = await startServer(t, {
      [PLUGIN]: partly(PLUGIN, {
        async generateManifest(requests) {
          let size = 0;
          for await (const { file } of requests) size += file?.chunk?.length ?? 0;
          return { manifests: [String(size)] };
        },
        async matchRepository(requests) {
          for await (const _ of requests) return { isSupported: true };
          return { isSupported: false };
        },
      }),
    });
    const plugin = startClient(t, address, { grpcWeb }).service(PLUGIN);
    const chunk = new Uint8Array(100_000).fill(7);
    async function* chunks(count: number): AsyncGenerator<AppStreamRequest> {
      try {
        for (let i = 0; i < count; i++) yield { file: { chunk } };
      } finally {
        isSourceEnded = true;
      }
    }
    assert.deepEqual(await plugin.generateManifest(chunks(100)), { manifests: ['10000000'] });
    assert.deepEqual(await plugin.generateManifest(streamOf<AppStreamRequest>()), { manifests: ['0'] });
    isSourceEnded = false;
    if (!grpcWeb) {
      // The service answers after the first message, so the rest is not read any more.
      assert.deepEqual(await plugin.matchRepository(chunks(1_000_000)), { isSupported: true });
      assert(isSourceEnded);
    }
    await assert.rejects(
      plugin.generateManifest(
        (async function* (): AsyncGenerator<AppStreamRequest> {
          yield { file: { chunk } };
          throw new ArgoError('INVALID_ARGUMENT', 'cannot read the file');
        })(),
      ),
      { message: 'cannot read the file' },
    );
  });

  test(`${kind}: time limits and cancelled calls`, async (t) => {
    const reasons: unknown[] = [];
    const { address } = await startServer(t, {
      [VERSION]: {
        version: ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              reasons.push(signal.reason.message);
              reject(signal.reason);
            });
          }),
      },
    });
    const client = startClient(t, address, { grpcWeb });
    await assert.rejects(client.service(VERSION).version({ timeoutMs: 50 }), {
      code: 'TIMEOUT',
      message: 'rpc error: code = DeadlineExceeded desc = context deadline exceeded',
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(client.service(VERSION).version({ signal: controller.signal }), {
      code: 'ABORTED',
      message: 'rpc error: code = Canceled desc = context canceled',
    });
    await until(() => reasons.length === 2, 'the services know');
    assert.match(String(reasons[1]), /context canceled/);
    await assert.rejects(client.service(VERSION).version({ signal: AbortSignal.abort() }), {
      code: 'ABORTED',
    });
  });

  test(`${kind}: messages above the limit`, async (t) => {
    const { address } = await startServer(
      t,
      {
        [PLUGIN]: partly(PLUGIN, {
          async generateManifest(requests) {
            const [first] = await collect(requests);
            return { manifests: ['y'.repeat(Number(first?.metadata?.appName ?? 0))] };
          },
        }),
      },
      { maxMessageSize: 100_000 },
    );
    const plugin = startClient(t, address, { grpcWeb, maxMessageSize: 50_000 }).service(PLUGIN);
    const ask = (size: number) =>
      plugin.generateManifest(streamOf<AppStreamRequest>({ metadata: { appName: String(size) } }));
    assert.equal((await ask(40_000)).manifests?.[0]?.length, 40_000);
    await assert.rejects(ask(60_000), /grpc: received message larger than max \(60004 vs. 50000\)/);
    await assert.rejects(ask(200_000), {
      message:
        'rpc error: code = ResourceExhausted desc = trying to send message larger than max (200004 vs. 100000)',
    });
    await assert.rejects(
      plugin.generateManifest(streamOf<AppStreamRequest>({ file: { chunk: new Uint8Array(200_000) } })),
      /grpc: received message larger than max \(200008 vs. 100000\)/,
    );
  });
}

test('an instance of a class as a service', async (t) => {
  class Versions implements VersionService<ServerExtra> {
    readonly #version = 'v1';
    async version() {
      return { Version: this.#version };
    }
  }
  const { address } = await startServer(t, { [VERSION]: new Versions() });
  assert.deepEqual(await versionOf(startClient(t, address)), { Version: 'v1' });
});

test('the interface of src/repo fits both ends of the connection', async (t) => {
  // This is mostly a test for the compiler.
  const service: RepoService = partly('repository.RepoServerService', {
    listRefs: async () => ({ branches: ['main'] }),
  });
  const implementation: RepoServerService<ServerExtra> = service;
  const { address } = await startServer(t, { 'repository.RepoServerService': implementation });
  const client: RepoService = startClient(t, address).service('repository.RepoServerService');
  const repo = { repo: 'https://example.com/guestbook.git' };
  assert.deepEqual(await client.listRefs({ repo }), { branches: ['main'] });
});
