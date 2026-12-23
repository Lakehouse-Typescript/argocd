/** Servers and services for the tests of src/rpc. */
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { sleep } from '../../src/async.ts';
import { type ClientOptions, RpcClient } from '../../src/rpc/client.ts';
import { Dispatcher, type Interceptor, type ServiceImplementations } from '../../src/rpc/dispatch.ts';
import { grpcWebHandler } from '../../src/rpc/grpc-web.ts';
import { HealthService } from '../../src/rpc/health.ts';
import { type ServiceName, serviceType } from '../../src/rpc/schema.ts';
import { RpcServer, type RpcServerOptions } from '../../src/rpc/server.ts';
import type { ServerExtra, Services } from '../../src/rpc/services.ts';
import { RpcError, Status } from '../../src/rpc/status.ts';

/** A service of which only some methods work. */
export function partly<N extends ServiceName>(
  name: N,
  methods: Partial<Services<ServerExtra>[N]>,
): Services<ServerExtra>[N] {
  const missing = serviceType(name).methods.map(({ tsName }): unknown[] => [
    tsName,
    () => {
      throw new RpcError(Status.Unimplemented, `${tsName} is not part of the test`);
    },
  ]);
  return Object.assign(Object.fromEntries(missing), methods);
}

/** Starts a server for one test and returns its address. */
export async function startServer(
  t: TestContext,
  services: ServiceImplementations,
  options: Partial<RpcServerOptions> & { interceptors?: Interceptor[] } = {},
): Promise<{ address: string; port: number; server: RpcServer }> {
  const { interceptors = [], ...rest } = options;
  const dispatcher = new Dispatcher({ services, interceptors, methods: new HealthService().methods });
  const server = new RpcServer({ dispatcher, http: grpcWebHandler(dispatcher, rest), ...rest });
  const listening = await server.listen({ port: 0, host: '127.0.0.1' });
  t.after(() => server.close(100));
  if (typeof listening === 'string') throw new Error('not a TCP port');
  return { address: `127.0.0.1:${listening.port}`, port: listening.port, server };
}

/** A client that is closed after the test. It does not encrypt unless told otherwise. */
export function startClient(
  t: TestContext,
  address: string,
  options: Partial<ClientOptions> = {},
): RpcClient {
  const client = new RpcClient({ address, tls: false, ...options });
  t.after(() => client.close());
  return client;
}

/** Reads a stream to its end. */
export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

/** Yields the items one after another. */
export async function* streamOf<T>(...items: T[]): AsyncGenerator<T> {
  yield* items;
}

/** Waits until a condition holds. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting until ${what}`);
}
