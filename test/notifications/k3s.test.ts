/** Runs this controller and the original one on a real cluster, each in a namespace of its own, and compares them. */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { KubeClient } from '../../src/cluster/client.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { createLogger } from '../../src/log.ts';
import { NOTIFIED_ANNOTATION } from '../../src/notifications/annotations.ts';
import { NotificationsController } from '../../src/notifications/controller.ts';
import { APPLICATIONS, CONFIG_MAPS, PROJECTS, SECRETS } from '../../src/notifications/objects.ts';
import { Database } from '../../src/settings/database.ts';
import { kubeObjectSource } from '../../src/settings/kube-source.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { clusterClient, createNamespace, deleteNamespace, needsCluster } from '../cluster/support/k3s.ts';
import { repositoriesOf } from './support.ts';

const BINARY = '/opt/oracle/bin/argocd';
const OURS = 'notif-ours';
const ORIGINAL = 'notif-original';
const NAMESPACES = [OURS, ORIGINAL];

const skip = needsCluster.skip || (!existsSync(BINARY) && `${BINARY} is missing`);

const core = (kind: string, name: string, more: object): KubernetesObject => ({
  apiVersion: 'v1',
  kind,
  metadata: { name },
  ...more,
});
const argo = (
  kind: string,
  name: string,
  annotations: Record<string, string>,
  more: object,
): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind,
  metadata: { name, annotations, labels: { app: name } },
  ...more,
});

/** The settings; every namespace has another path, so that the requests can be told apart. */
const settings = (url: string): Record<string, string> => ({
  'service.webhook.hook': `url: ${url}\nheaders:\n- name: Authorization\n  value: Bearer $token`,
  'template.health':
    'webhook:\n  hook:\n    method: POST\n    path: /{{.app.metadata.name}}/{{.recipient}}\n    body: |\n      {"health": "{{.app.status.health.status}}", "project": "{{.appProject.spec.description}}"}',
  'trigger.on-health':
    '- when: app.status.health.status in ["Healthy", "Degraded"]\n  oncePer: app.status.health.status\n  send: [health]',
  'trigger.on-degraded': '- when: app.status.health.status == "Degraded"\n  send: [health]',
  subscriptions: '- recipients: ["hook:everybody"]\n  triggers: [on-degraded]\n  selector: app=guestbook',
});

describe('the controller on a real cluster', { skip }, () => {
  const client: KubeClient = clusterClient();
  const requests: string[] = [];
  const logs: Record<string, string[]> = { [OURS]: [], [ORIGINAL]: [] };
  const signal = AbortSignal.timeout(60_000);
  let server: Server;
  let url = '';
  let child: ChildProcess | undefined;
  let controller: NotificationsController | undefined;
  let manager: SettingsManager | undefined;

  const requestsOf = (namespace: string): string[] =>
    requests
      .filter((request) => request.includes(`/${namespace}/`))
      .map((request) => request.replace(`/${namespace}/`, '/'))
      .sort();
  const forBoth = (run: (namespace: string) => Promise<unknown>): Promise<unknown> =>
    Promise.all(NAMESPACES.map(run));

  before(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8').on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        const fields = request.rawHeaders.join('|');
        requests.push(`${request.method} ${request.url} ${fields} ${body}`);
        response.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await forBoth(async (namespace) => {
      const options = { namespace, signal };
      await deleteNamespace(client, namespace);
      await createNamespace(client, namespace);
      const data = settings(`${url}/${namespace}`);
      await client.create(CONFIG_MAPS, core('ConfigMap', 'argocd-notifications-cm', { data }), options);
      const stringData = { token: 'abc' };
      await client.create(SECRETS, core('Secret', 'argocd-notifications-secret', { stringData }), options);
      await client.create(CONFIG_MAPS, core('ConfigMap', 'argocd-cm', { data: {} }), options);
      const project = { spec: { description: 'test', sourceRepos: ['*'] } };
      const annotations = { 'notifications.argoproj.io/subscribe.on-health.hook': 'project' };
      await client.create(PROJECTS, argo('AppProject', 'default', annotations, project), options);
      for (const name of ['guestbook', 'other']) {
        const subscription = { [`notifications.argoproj.io/subscribe.on-health.hook`]: name };
        const app = {
          spec: {
            project: 'default',
            source: { repoURL: 'https://example.com/x.git', path: '.' },
            destination: {},
          },
          status: { health: { status: 'Healthy' } },
        };
        await client.create(APPLICATIONS, argo('Application', name, subscription, app), options);
      }
    });
  });

  after(async () => {
    child?.kill();
    if (child) await once(child, 'close');
    await controller?.close();
    await manager?.close();
    await forBoth((namespace) => deleteNamespace(client, namespace));
    client.close();
    server.close();
  });

  /** Waits until the state of the applications has a number of entries in both namespaces. */
  async function untilNotified(entries: Record<string, number>): Promise<void> {
    await forBoth(async (namespace) => {
      for (const [name, count] of Object.entries(entries)) {
        while (Object.keys(await stateOf(namespace, name)).length !== count)
          await sleep(100, undefined, { signal });
      }
    });
    // The change of the annotation leads to one more look at the application.
    await sleep(500);
  }

  async function stateOf(namespace: string, name: string): Promise<Record<string, number>> {
    const app = await client.get(APPLICATIONS, name, { namespace, signal });
    return JSON.parse(app.metadata?.annotations?.[NOTIFIED_ANNOTATION] ?? '{}') as Record<string, number>;
  }

  async function assertSame(): Promise<void> {
    assert.deepEqual(requestsOf(OURS), requestsOf(ORIGINAL));
    for (const name of ['guestbook', 'other']) {
      const [ours = {}, original = {}] = await Promise.all(
        NAMESPACES.map((namespace) => stateOf(namespace, name)),
      );
      assert.deepEqual(Object.keys(ours).sort(), Object.keys(original).sort());
    }
  }

  it('sends and remembers the same', { timeout: 60_000 }, async () => {
    child = spawn(
      BINARY,
      [
        '--namespace',
        ORIGINAL,
        '--metrics-port',
        '19001',
        '--argocd-repo-server',
        '127.0.0.1:1',
        '--argocd-repo-server-plaintext',
      ],
      {
        env: { ...process.env, ARGOCD_BINARY_NAME: 'argocd-notifications', HOME: '/nonexistent' },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => logs[ORIGINAL]?.push(chunk));
    const logger = createLogger({ format: 'json', write: (line) => logs[OURS]?.push(`${line}\n`) });
    manager = await SettingsManager.open(kubeObjectSource(client, OURS), { signal });
    const { repoServer } = repositoriesOf({ data: {}, app: {} });
    const options = { kube: client, namespace: OURS, logger, settings: manager, repoServer };
    controller = await NotificationsController.start({ ...options, database: new Database(manager) }, signal);

    await untilNotified({ guestbook: 2, other: 2 });
    await assertSame();
    assert.equal(requestsOf(OURS).length, 4);
  });

  it('notices a change', { timeout: 60_000 }, async () => {
    const patch = { status: { health: { status: 'Degraded' } } };
    await forBoth((namespace) =>
      client.patch(APPLICATIONS, 'guestbook', 'merge', patch, { namespace, signal }),
    );
    await untilNotified({ guestbook: 5, other: 2 });
    await assertSame();
    assert.equal(requestsOf(OURS).length, 7);
  });

  it('forgets a condition that is no longer true', { timeout: 60_000 }, async () => {
    const patch = { status: { health: { status: 'Healthy' } } };
    await forBoth((namespace) =>
      client.patch(APPLICATIONS, 'guestbook', 'merge', patch, { namespace, signal }),
    );
    await untilNotified({ guestbook: 4 });
    await assertSame();
    assert.equal(requestsOf(OURS).length, 7);
  });

  it('counts and logs the same', { timeout: 60_000 }, async () => {
    const metrics = await (await fetch('http://127.0.0.1:19001/metrics', { signal })).text();
    const linesOf = (text = ''): string[] =>
      text.split('\n').filter((line) => line.includes('argocd_notifications_'));
    const deliveries = (line: string): boolean => line.includes('deliveries');
    assert.deepEqual(
      linesOf(controller?.metrics.render()).filter(deliveries),
      linesOf(metrics).filter(deliveries),
    );
    // How often an application is looked at depends on the time, so every line counts once.
    const messagesOf = (namespace: string): string[] => {
      // The first lines of the original come before it knows the format.
      const lines = (logs[namespace] ?? [])
        .join('')
        .split('\n')
        .filter((line) => line.startsWith('{'));
      const parsed = lines.map(
        (line) => JSON.parse(line) as { level: string; msg: string; resource?: string },
      );
      const wanted = parsed.filter(({ resource }) => resource !== undefined);
      return [
        ...new Set(
          wanted.map(({ level, msg, resource }) =>
            `${level} ${resource} ${msg}`.replaceAll(namespace, 'argocd'),
          ),
        ),
      ].sort();
    };
    assert.deepEqual(messagesOf(OURS), messagesOf(ORIGINAL));
  });
});
