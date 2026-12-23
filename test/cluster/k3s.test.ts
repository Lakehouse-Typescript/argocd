/** The cache, watches, logs and commands on a real cluster. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { text } from 'node:stream/consumers';
import { after, before, describe, type TestContext, test } from 'node:test';
import { isExpired } from '../../src/cluster/api-error.ts';
import { ClusterCache } from '../../src/cluster/cache.ts';
import { KubeClient } from '../../src/cluster/client.ts';
import { getArray, getPath } from '../../src/json/index.ts';
import { type KubernetesObject, keyText, nameOf } from '../../src/kube/types.ts';
import { infoOf } from './support/guestbook.ts';
import {
  clusterClient,
  clusterConnection,
  createNamespace,
  deleteNamespace,
  needsCluster,
} from './support/k3s.ts';

const NAMESPACE = 'cluster-live';
const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps', namespaced: true };
const PODS = { group: '', version: 'v1', name: 'pods', namespaced: true };
const DEPLOYMENTS = { group: 'apps', version: 'v1', name: 'deployments', namespaced: true };

const configMap = (name: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, namespace: NAMESPACE, labels: { 'app.kubernetes.io/instance': 'guestbook' } },
});

/** Waits until a condition holds; pulling an image can take a while. */
async function until(condition: () => boolean | Promise<boolean>, seconds = 20): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`still not true: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Passes connections on to the cluster until they are dropped. */
async function startForwarder(t: TestContext, port: number) {
  const sockets = new Set<Socket>();
  const server = createServer((from) => {
    const to = connect(port, '127.0.0.1');
    for (const socket of [from, to]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        from.destroy();
        to.destroy();
      });
    }
    from.pipe(to).pipe(from);
  });
  const drop = (): void => {
    for (const socket of sockets) socket.destroy();
  };
  t.after(() => {
    server.close();
    drop();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, drop, count: () => sockets.size / 2 };
}

describe('a real cluster', needsCluster, () => {
  let client: KubeClient;
  before(async () => {
    client = clusterClient({ qps: 1000 });
    await deleteNamespace(client, NAMESPACE);
    await createNamespace(client, NAMESPACE);
  });
  after(async () => {
    await deleteNamespace(client, NAMESPACE);
    client.close();
  });

  test('a watch from long ago is refused, so that it starts over', async () => {
    const read = async (): Promise<void> => {
      for await (const _event of client.watch(CONFIG_MAPS, { resourceVersion: '1' })) return;
    };
    const error = await read().catch((reason: unknown) => reason);
    assert.equal(isExpired(error), true, String(error));
  });

  test('the cache follows the cluster, also after all connections broke', async (t) => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    const connection = clusterConnection();
    const forwarder = await startForwarder(t, Number(new URL(connection.server).port));
    const own = new KubeClient(
      { ...connection, server: `https://127.0.0.1:${forwarder.port}` },
      { qps: 1000 },
    );
    const cache = new ClusterCache({
      client: own,
      describe: (object, isRoot) => {
        const appName = isRoot ? (object.metadata?.labels?.['app.kubernetes.io/instance'] ?? '') : '';
        return { info: infoOf(object, appName), keepManifest: appName !== '' };
      },
    });
    t.after(async () => {
      await cache[Symbol.asyncDispose]();
      own.close();
    });
    await cache.ensureSynced();
    const { apisCount, resourcesCount, serverVersion } = cache.status();
    assert.ok(apisCount > 40, String(apisCount));
    assert.ok(resourcesCount > 100, String(resourcesCount));
    assert.match(serverVersion, /^v1\.\d+\.\d+$/);
    assert.equal(cache.isNamespaced('apps', 'Deployment'), true);

    const has = (name: string): boolean =>
      cache.get(keyText({ group: '', kind: 'ConfigMap', namespace: NAMESPACE, name })) !== undefined;
    await client.create(CONFIG_MAPS, configMap('first'));
    await until(() => has('first'));
    forwarder.drop();
    await client.create(CONFIG_MAPS, configMap('second'));
    await client.delete(CONFIG_MAPS, 'first', { namespace: NAMESPACE });
    await until(() => has('second') && !has('first'));

    // Deployment, replica set and pod are one tree.
    const labels = { app: 'web' };
    const deployment = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', namespace: NAMESPACE, labels: { 'app.kubernetes.io/instance': 'guestbook' } },
      spec: {
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: { containers: [{ name: 'web', image: 'example.com/none:1', imagePullPolicy: 'Never' }] },
        },
      },
    };
    await client.create(DEPLOYMENTS, deployment);
    const tree = (): string[] => {
      const kinds: string[] = [];
      cache.iterateHierarchy(
        [{ group: 'apps', kind: 'Deployment', namespace: NAMESPACE, name: 'web' }],
        ({ kind }) => {
          kinds.push(kind);
          return true;
        },
      );
      return kinds;
    };
    await until(() => tree().length >= 3);
    assert.deepEqual(tree(), ['Deployment', 'ReplicaSet', 'Pod']);

    const managed = await cache.getManagedLiveObjects([deployment], 'guestbook');
    assert.deepEqual([...managed.values()].map(nameOf).sort(), ['second', 'web']);
    await client.delete(DEPLOYMENTS, 'web', { namespace: NAMESPACE, propagationPolicy: 'Background' });
    await until(() => tree().length === 0);
    assert.deepEqual(warnings, []);
  });

  /** Starts a pod with two containers, `main` and `other`. */
  async function startPod(pod: string): Promise<void> {
    await client.create(PODS, {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: pod, namespace: NAMESPACE },
      spec: {
        terminationGracePeriodSeconds: 0,
        containers: [
          { name: 'main', image: 'busybox:1.37', command: ['sh', '-c', 'echo one; echo two; sleep 600'] },
          { name: 'other', image: 'busybox:1.37', command: ['sh', '-c', 'echo other; sleep 600'] },
        ],
      },
    } as KubernetesObject);
    await until(async () => {
      const { status } = await client.get(PODS, pod, { namespace: NAMESPACE });
      const statuses = getArray(status, 'containerStatuses');
      return statuses.length === 2 && statuses.every((item) => getPath(item, 'ready') === true);
    }, 90);
  }

  test('logs of a pod', async () => {
    const pod = 'talker';
    await startPod(pod);
    const logs = async (options: Parameters<KubeClient['logs']>[2]): Promise<string> =>
      text(await client.logs(NAMESPACE, pod, options));
    await until(async () => (await logs({ container: 'main' })) === 'one\ntwo\n');
    assert.equal(await logs({ container: 'main', tailLines: 1 }), 'two\n');
    assert.match(await logs({ container: 'other', timestamps: true }), /^\d{4}-\d\d-\d\dT\S+ other\n$/);
    await assert.rejects(client.logs(NAMESPACE, pod), {
      message: 'a container name must be specified for pod talker, choose one of: [main other]',
    });
    const abort = new AbortController();
    const following = await client.logs(NAMESPACE, pod, {
      container: 'main',
      follow: true,
      signal: abort.signal,
    });
    assert.equal(String((await once(following, 'data'))[0]).slice(0, 4), 'one\n');
    abort.abort();
    await assert.rejects(text(following));
  });

  test('commands in a pod', async (t) => {
    const pod = 'shell';
    await startPod(pod);
    const run = async (command: string[], input?: string) => {
      const session = await client.exec(NAMESPACE, pod, {
        container: 'main',
        command,
        stdin: input !== undefined,
      });
      session.stdin.end(input);
      const [stdout, stderr] = await Promise.all([text(session.stdout), text(session.stderr)]);
      return { stdout, stderr, exitCode: await session.exitCode };
    };
    assert.deepEqual(await run(['sh', '-c', 'echo out; echo err >&2; exit 3']), {
      stdout: 'out\n',
      stderr: 'err\n',
      exitCode: 3,
    });
    // Large enough to need many frames, and the end of the input must reach the command.
    const input = 'guestbook '.repeat(300_000);
    assert.deepEqual(await run(['cat'], input), { stdout: input, stderr: '', exitCode: 0 });
    await assert.rejects(
      (await client.exec(NAMESPACE, pod, { container: 'main', command: ['nope'] })).exitCode,
      {
        code: 'KUBERNETES_API',
        message: /"nope"/,
      },
    );
    await assert.rejects(client.exec(NAMESPACE, 'missing', { command: ['id'] }), {
      code: 'NOT_FOUND',
      message: 'pods "missing" not found',
    });

    const terminal = await client.exec(NAMESPACE, pod, {
      container: 'main',
      command: ['sh'],
      stdin: true,
      tty: true,
      signal: t.signal,
    });
    let screen = '';
    terminal.stdout.on('data', (chunk: Buffer) => {
      screen += chunk.toString();
    });
    terminal.resize(123, 45);
    await until(() => {
      terminal.stdin.write('stty size\n');
      return screen.includes('45 123');
    });
    terminal.close();
    await assert.rejects(terminal.exitCode, { code: 'ABORTED' });
  });
});
