/** The environment variables of the cluster cache and the Kubernetes client, and how the cache stores an object. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  cacheSettingsFromEnv,
  clientOptionsFromEnv,
  DEFAULT_CACHE_SETTINGS,
} from '../../src/cluster/cache-settings.ts';
import { ownersOf, Resource } from '../../src/cluster/resource.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import { until } from './support/cache.ts';
import { infoOf, makeObject } from './support/guestbook.ts';

test('the cache is configured by environment variables', () => {
  assert.deepEqual(cacheSettingsFromEnv({}), DEFAULT_CACHE_SETTINGS);
  assert.deepEqual(
    cacheSettingsFromEnv({
      ARGOCD_CLUSTER_CACHE_RESYNC_DURATION: '1d',
      ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION: '1h30m',
      ARGOCD_CLUSTER_SYNC_RETRY_TIMEOUT_DURATION: '0',
      ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE: '100',
      ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE: '+7',
      ARGOCD_CLUSTER_CACHE_ATTEMPT_LIMIT: '3',
      ARGOCD_CLUSTER_CACHE_RETRY_USE_BACKOFF: 'true',
      ARGOCD_CLUSTER_CACHE_BATCH_EVENTS_PROCESSING: 'FALSE',
      ARGOCD_CLUSTER_CACHE_EVENTS_PROCESSING_INTERVAL: '250ms',
    }),
    {
      resyncMs: 86_400_000,
      watchResyncMs: 5_400_000,
      syncRetryMs: 0,
      listPageSize: 100,
      listConcurrency: 7,
      listAttempts: 3,
      listBackoff: true,
      batchEvents: false,
      eventIntervalMs: 250,
    },
  );
});

test('values that make no sense are reported and ignored', () => {
  const warnings: string[] = [];
  const logger = { ...silentLogger, warn: (message: string) => warnings.push(message) };
  const env = {
    ARGOCD_CLUSTER_CACHE_RESYNC_DURATION: 'soon',
    ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE: '1.5',
    ARGOCD_CLUSTER_CACHE_ATTEMPT_LIMIT: '0',
    ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION: '-1m',
    ARGOCD_CLUSTER_CACHE_RETRY_USE_BACKOFF: 'yes',
  };
  assert.deepEqual(cacheSettingsFromEnv(env, logger), DEFAULT_CACHE_SETTINGS);
  assert.deepEqual(warnings.sort(), [
    "Could not parse '1.5' as a number from environment ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE",
    "Could not parse 'soon' as a duration from environment ARGOCD_CLUSTER_CACHE_RESYNC_DURATION",
    "Could not parse 'yes' as a boolean from environment ARGOCD_CLUSTER_CACHE_RETRY_USE_BACKOFF",
    'Value in ARGOCD_CLUSTER_CACHE_ATTEMPT_LIMIT is 0, which is less than minimum 1 allowed',
    'Value in ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION is -1m0s, which is less than minimum 0s allowed',
  ]);
});

test('the client is configured by environment variables', () => {
  assert.deepEqual(clientOptionsFromEnv({}), {
    qps: 50,
    burst: 100,
    timeouts: { connectMs: 30_000, tlsHandshakeMs: 10_000, idleMs: 60_000 },
  });
  assert.deepEqual(
    clientOptionsFromEnv({
      ARGOCD_K8S_CLIENT_QPS: '10',
      ARGOCD_K8SCLIENT_RETRY_MAX: '2',
      ARGOCD_K8SCLIENT_RETRY_BASE_BACKOFF: '20',
      ARGOCD_K8S_TCP_TIMEOUT: '5s',
      ARGOCD_K8S_SERVER_SIDE_TIMEOUT: '32s',
    }),
    {
      qps: 10,
      burst: 20,
      timeouts: { connectMs: 5000, tlsHandshakeMs: 10_000, idleMs: 60_000 },
      retry: { attempts: 2, delayMs: 20 },
      serverTimeoutSeconds: 32,
    },
  );
  const zero = clientOptionsFromEnv({ ARGOCD_K8S_CLIENT_QPS: '0' });
  assert.deepEqual([zero.qps, zero.burst], [5, 10]);
});

test('a manifest survives compression, also with integers that a float cannot hold', () => {
  const spec = {
    replicas: 3,
    ratio: 0.5,
    largeValue: 9007199254740993n,
    nested: { text: '<ä>', none: null },
  };
  const object = makeObject('apps/v1', 'Deployment', 'web', {}, { spec } as KubernetesObject);
  const store = (keepManifest: boolean, compress: boolean): Resource =>
    new Resource(object, { owners: ownersOf(object), info: infoOf(object), keepManifest, compress });
  const packed = store(true, true);
  assert.deepEqual(packed.manifest, object);
  assert.notEqual(packed.manifest, object);
  assert.equal(store(true, false).manifest, object);
  assert.equal(store(false, true).hasManifest, false);
  assert.equal(store(false, true).manifest, undefined);
});

test('compressed manifests take no more memory than they need', async () => {
  const object = makeObject('v1', 'ConfigMap', 'web');
  const options = { owners: [], info: infoOf(object), keepManifest: true, compress: true };
  setFlagsFromString('--expose-gc');
  const collectGarbage: () => void = runInNewContext('gc');
  const measure = (): number => {
    collectGarbage();
    return process.memoryUsage().arrayBuffers;
  };
  const before = measure();
  const resources = Array.from({ length: 1000 }, () => new Resource(object, options));
  // Memory is freed in the background.
  await until(() => measure() - before < resources.length * 1000, 'less than 1000 bytes each');
});
