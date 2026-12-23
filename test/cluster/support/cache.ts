/** Starts a cluster cache for a fake API server. */
import type { TestContext } from 'node:test';
import { ClusterCache, type ClusterCacheOptions } from '../../../src/cluster/cache.ts';
import { KubeClient } from '../../../src/cluster/client.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { FakeApiServer } from './fake-api-server.ts';
import { infoOf } from './guestbook.ts';

/** A fake API server that holds the given objects until the end of the test. */
export async function startApi(t: TestContext, ...objects: KubernetesObject[]): Promise<FakeApiServer> {
  const api = await FakeApiServer.start();
  t.after(() => api.close());
  api.requireNamespaces = false;
  for (const object of objects) api.put(object);
  return api;
}

/**
 * A cache of a fake API server that keeps all manifests and processes events at once. Its objects belong to the
 * application in the label `app.kubernetes.io/instance`.
 */
export function startCache(
  t: TestContext,
  api: FakeApiServer,
  options: Partial<ClusterCacheOptions> = {},
): ClusterCache {
  const client = new KubeClient(api.connection, { qps: 10_000, burst: 10_000 });
  const cache = new ClusterCache({
    client,
    describe: (object, isRoot) => {
      const appName = isRoot ? (object.metadata?.labels?.['app.kubernetes.io/instance'] ?? '') : '';
      return { info: infoOf(object, appName), keepManifest: true };
    },
    ...options,
    settings: { batchEvents: false, ...options.settings },
  });
  // Before the server stops, because it waits for the open connections.
  t.after(async () => {
    await cache[Symbol.asyncDispose]();
    client.close();
  });
  return cache;
}

/** Waits until a condition holds, and fails after some seconds. */
export async function until(condition: () => boolean, what = String(condition)): Promise<void> {
  const end = performance.now() + 8000;
  while (!condition()) {
    if (performance.now() > end) throw new Error(`still not true: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
