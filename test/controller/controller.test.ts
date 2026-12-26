/** The whole controller against a fake API server. */
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import type { AppProject } from '../../src/api/types.ts';
import { needsOperation } from '../../src/controller/reconciler.ts';
import { cloneJson, getObject } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { SERVER_VERSION } from '../../src/version.ts';
import { until } from '../cluster/support/cache.ts';
import { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import { configMap, Installation, NAMESPACE } from './support/installation.ts';

const FINALIZERS = ['resources-finalizer.argocd.argoproj.io'];
const AUTOMATED = { syncPolicy: { automated: { selfHeal: true, prune: true } } };
const SYNCED = 'Synced, Healthy, Succeeded';
/** What `argocd app get --refresh` adds. */
const REFRESH = { 'argocd.argoproj.io/refresh': 'normal' };

/** Changes an application the way a user would, without touching the rest. */
function edit(
  installation: Installation,
  name: string,
  change: (application: KubernetesObject & { spec: Record<string, unknown> }) => void,
): void {
  const application = cloneJson(installation.application(name)) as never;
  change(application);
  installation.api.put(application);
}

const refresh = (installation: Installation, name: string): void =>
  edit(installation, name, (application) => {
    application.metadata = { ...application.metadata, annotations: REFRESH };
  });

const metricsOf = async (port: number | undefined): Promise<string[]> =>
  (await (await fetch(`http://127.0.0.1:${port}/metrics`)).text())
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map(sortLabels);

/** A line of metrics with its labels in alphabetical order. */
const sortLabels = (line: string): string =>
  line.replace(/\{(.*)\}/, (_, labels: string) => `{${labels.split(',').sort().join()}}`);

suite('application controller', () => {
  test('compares, syncs, heals, prunes and deletes', async (t) => {
    const installation = await Installation.start(t);
    const { api, manifests } = installation;
    const data = (name: string) => getObject(api.get('v1', 'ConfigMap', 'web', name), 'data');
    manifests.set('guestbook', [configMap('settings', { color: 'blue' }), configMap('other')]);
    installation.putApplication('guestbook', { metadata: { finalizers: FINALIZERS } });
    await installation.startController();
    await until(() => installation.stateOf('guestbook') === 'OutOfSync, Missing, -');
    assert.equal(data('settings'), undefined, 'nothing happens without being asked');

    edit(installation, 'guestbook', ({ spec }) => Object.assign(spec, AUTOMATED));
    await until(() => installation.stateOf('guestbook') === SYNCED);
    assert.deepEqual(data('settings'), { color: 'blue' });

    api.put({ ...api.get('v1', 'ConfigMap', 'web', 'settings'), data: { color: 'red' } });
    await until(() => data('settings')?.color === 'blue', 'the change is undone');

    installation.revision = '2'.repeat(40);
    manifests.set('guestbook', [configMap('settings', { color: 'green' })]);
    refresh(installation, 'guestbook');
    await until(() => data('settings')?.color === 'green' && !data('other'), 'the new commit is there');
    await until(() => installation.stateOf('guestbook') === SYNCED);
    const application = installation.application('guestbook');
    assert.equal(application?.status?.sync?.revision, installation.revision);
    assert.equal(application?.metadata.annotations?.['argocd.argoproj.io/refresh'], undefined);
    assert.equal(application?.status?.history?.length, 2);
    const completed = `OperationCompleted: Sync operation to ${installation.revision} succeeded`;
    await until(() => installation.eventsOf('guestbook').includes(completed));

    edit(installation, 'guestbook', (object) => {
      object.metadata = { ...object.metadata, deletionTimestamp: new Date().toISOString() };
    });
    await until(() => !installation.application('guestbook'));
    assert.equal(data('settings'), undefined);
  });

  test('runs the operation that a user asks for, and one that another controller has left', async (t) => {
    const installation = await Installation.start(t);
    installation.manifests.set('guestbook', [configMap('settings')]);
    const operation = { sync: { revision: 'main' }, initiatedBy: { username: 'admin' } };
    installation.putApplication('guestbook', { operation });
    let isStuck = true;
    installation.api.intercept = ({ method, path }) =>
      isStuck && method === 'PATCH' && path.includes('/configmaps/')
        ? { status: 503, body: { kind: 'Status', reason: 'ServiceUnavailable', message: 'come back later' } }
        : undefined;
    const first = await installation.startController();
    await until(() => installation.application('guestbook')?.status?.operationState !== undefined);
    const started = performance.now();
    await first.close();
    assert.ok(performance.now() - started < 1000, 'closing does not wait for the operation');
    assert.equal(installation.api.watchCount('applications.argoproj.io'), 0);

    isStuck = false;
    await installation.startController();
    await until(
      () => (installation.application('guestbook')?.status?.operationState?.finishedAt ?? '') !== '',
    );
    assert.equal(needsOperation(installation.application('guestbook')!), false);
  });

  test('reports metrics, health and the state of the cluster', async (t) => {
    const installation = await Installation.start(t);
    installation.manifests.set('guestbook', [configMap('settings')]);
    installation.putApplication('guestbook', { spec: AUTOMATED });
    const controller = await installation.startController({ metricsPort: 0 });
    await until(() => installation.stateOf('guestbook') === SYNCED);
    const { server } = installation.api.connection;

    const app = 'namespace="argocd",name="guestbook",project="default"';
    const lines = await metricsOf(controller.metricsPort);
    const info = `argocd_app_info{${app},autosync_enabled="true",repo="https://git.example.com/apps",dest_server="${server}",dest_namespace="web",sync_status="Synced",health_status="Healthy",hydrator_status="",operation="",phase="Succeeded"} 1`;
    for (const line of [
      info,
      `argocd_app_sync_total{${app},dest_server="${server}",phase="Succeeded",dry_run="false"} 1`,
      `argocd_cluster_connection_status{server="${server}",k8s_version="v1.37.4"} 1`,
      `argocd_info{version="${SERVER_VERSION}"} 1`,
    ])
      assert.ok(lines.includes(sortLabels(line)), `${line} is missing in\n${lines.join('\n')}`);
    const health = await fetch(`http://127.0.0.1:${controller.metricsPort}/healthz?full=true`);
    assert.equal(health.status, 200);

    const saved = await installation.appState.getClusterInfo(server);
    assert.equal(saved?.applicationsCount, 1);
    const tree = await installation.appState.getResourcesTree('guestbook');
    assert.deepEqual(
      tree?.nodes?.map(({ name }) => name),
      ['settings'],
    );
  });

  test('takes over clusters and projects that change', async (t) => {
    const installation = await Installation.start(t, { project: { destinations: [] } });
    const { api, manifests } = installation;
    const other = await FakeApiServer.start();
    t.after(() => other.close());
    other.requireNamespaces = false;
    manifests.set('guestbook', [configMap('settings')]);
    installation.putApplication('guestbook', {
      spec: { ...AUTOMATED, destination: { name: 'other', namespace: 'web' } },
    });
    await installation.startController();
    const conditions = (): string =>
      installation
        .application('guestbook')
        ?.status?.conditions?.map(({ message }) => message)
        .join() ?? '';
    await until(() => conditions().includes('there are no clusters with this name: other'));

    installation.addCluster('other', other);
    refresh(installation, 'guestbook');
    await until(() => conditions().includes('do not match any of the allowed destinations in project'));

    const project = cloneJson(api.get('argoproj.io/v1alpha1', 'AppProject', NAMESPACE, 'default'));
    const { spec } = project as Partial<AppProject>;
    spec!.destinations = [{ server: '*', namespace: '*' }];
    api.put(project!);
    refresh(installation, 'guestbook');
    await until(() => installation.stateOf('guestbook') === SYNCED);
    assert.ok(other.get('v1', 'ConfigMap', 'web', 'settings'));
    assert.equal(api.get('v1', 'ConfigMap', 'web', 'settings'), undefined);
  });

  test('ignores applications in namespaces that are not allowed', async (t) => {
    const installation = await Installation.start(t, { project: { sourceNamespaces: ['*'] } });
    installation.manifests.set('guestbook', [configMap('settings')]);
    for (const namespace of ['team-a', 'team-b', 'other']) {
      installation.api.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } });
      installation.putApplication('guestbook', { metadata: { name: 'guestbook', namespace } });
    }
    await installation.startController({ applicationNamespaces: ['team-*'] });
    await until(() =>
      ['team-a', 'team-b'].every((name) => installation.stateOf('guestbook', name)[0] !== '-'),
    );
    assert.equal(installation.stateOf('guestbook', 'other'), '-, -, -');
  });

  test('controllers of a deployment share the clusters', async (t) => {
    const installation = await Installation.start(t);
    const { api, manifests } = installation;
    const deployment = (replicas: number): KubernetesObject => ({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'controller', namespace: NAMESPACE },
      spec: { replicas },
    });
    api.put(deployment(2));
    const others = await Promise.all(['b', 'c', 'd'].map(() => FakeApiServer.start()));
    for (const [index, other] of others.entries()) {
      t.after(() => other.close());
      other.requireNamespaces = false;
      installation.addCluster(`other-${index}`, other);
      manifests.set(`app-${index}`, [configMap('settings')]);
      installation.putApplication(`app-${index}`, {
        spec: { ...AUTOMATED, destination: { name: `other-${index}`, namespace: 'web' } },
      });
    }
    const start = (hostname: string) =>
      installation.startController({
        sharding: {
          algorithm: 'round-robin',
          dynamic: { deployment: 'controller', heartbeatMs: 100 },
          hostname,
        },
      });
    const isSynced = (index: number): boolean => installation.stateOf(`app-${index}`) === SYNCED;
    const watched = (): number => others.filter((other) => other.watchCount() > 0).length;

    const first = await start('first');
    await until(() => [0, 1, 2].filter(isSynced).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const byFirst = [0, 1, 2].filter(isSynced);
    assert.ok(byFirst.length < 3, 'half of the clusters wait for the second controller');
    assert.equal(watched(), byFirst.length);
    await start('second');
    await until(() => [0, 1, 2].every(isSynced));

    await first.close();
    api.put(deployment(1));
    await until(() => watched() === 3, 'the second controller looks after everything');
  });

  test('goes on after the API server lost all connections and forgot what happened', async (t) => {
    const installation = await Installation.start(t);
    const { api, manifests } = installation;
    manifests.set('first', [configMap('first')]);
    manifests.set('second', [configMap('second')]);
    installation.putApplication('first', { spec: AUTOMATED });
    await installation.startController();
    await until(() => installation.stateOf('first') === SYNCED);
    installation.putApplication('second', { spec: AUTOMATED });
    api.compact();
    api.dropConnections();
    api.remove('argoproj.io/v1alpha1', 'Application', NAMESPACE, 'first');
    await until(() => installation.stateOf('second') === SYNCED);
  });
});
