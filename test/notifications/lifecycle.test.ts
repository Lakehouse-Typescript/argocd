/** How the controller starts, stops, and deals with failures of the API server. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { NOTIFIED_ANNOTATION } from '../../src/notifications/annotations.ts';
import {
  NotificationsController,
  type NotificationsControllerOptions,
  notificationsOptionsFromEnv,
} from '../../src/notifications/controller.ts';
import { FakeKubernetes } from '../applicationset/fake-kubernetes.ts';
import {
  FakeNetwork,
  guestbook,
  type LogLine,
  recordingLogger,
  repositoriesOf,
  type World,
} from './support.ts';

const SUBSCRIPTION = 'notifications.argoproj.io/subscribe.always.w';
const DATA = {
  'service.webhook.w': 'url: http://hooks.example.com\nretryMax: 0',
  'template.t': 'webhook: {w: {method: POST, body: "{{.app.metadata.name}}"}}',
  'trigger.always': '- when: "true"\n  send: [t]',
  'trigger.old':
    '- when: time.Now().Sub(time.Parse(app.metadata.creationTimestamp)).Minutes() >= 2\n  send: [t]',
};
const world: World = { data: DATA, app: guestbook };
const configMap = {
  kind: 'ConfigMap',
  metadata: { name: 'argocd-notifications-cm', namespace: 'argocd' },
  data: DATA,
};
const app = (metadata: object = {}): KubernetesObject => ({
  ...guestbook,
  status: {},
  metadata: { ...guestbook.metadata, annotations: { [SUBSCRIPTION]: '' }, ...metadata },
});

/** Starts a controller for the test and closes it afterwards. */
async function withController(
  kube: FakeKubernetes,
  run: (parts: {
    network: FakeNetwork;
    logs: LogLine[];
    controller: NotificationsController;
  }) => Promise<void>,
  options: Partial<NotificationsControllerOptions> = {},
): Promise<void> {
  const network = new FakeNetwork();
  const logs: LogLine[] = [];
  const controller = await NotificationsController.start({
    kube,
    namespace: 'argocd',
    ...repositoriesOf(world),
    http: { env: {}, connect: network.connect },
    logger: recordingLogger(logs),
    ...options,
  });
  try {
    await run({ network, logs, controller });
  } finally {
    await controller.close();
    await network.close();
  }
}

/** Waits until something is true. Needs no timers, which some tests replace. */
async function until(isTrue: () => boolean): Promise<void> {
  for (const end = performance.now() + 5000; !isTrue(); ) {
    assert.ok(performance.now() < end, 'it did not happen');
    await setImmediate();
  }
}

const stateOf = (kube: FakeKubernetes): string | undefined =>
  kube.all('applications')[0]?.metadata?.annotations?.[NOTIFIED_ANNOTATION];
const countOf = (logs: readonly LogLine[], text: string): number =>
  logs.filter(({ msg }) => msg.startsWith(text)).length;

describe('the life of the controller', () => {
  it('does not start when it should stop already', async () => {
    const options = { kube: new FakeKubernetes(), namespace: 'argocd', ...repositoriesOf(world) };
    await assert.rejects(NotificationsController.start(options, AbortSignal.abort()), { code: 'ABORTED' });
  });

  it('stops while it waits for the API server', async () => {
    const kube = new FakeKubernetes();
    kube.onRequest = () => {
      throw new Error('no connection');
    };
    const options = { kube, namespace: 'argocd', ...repositoriesOf(world) };
    await assert.rejects(NotificationsController.start(options, AbortSignal.timeout(20)), {
      code: 'ABORTED',
    });
  });

  it('ends what it is doing when it is closed, and remembers it', async () => {
    const kube = new FakeKubernetes([configMap, app()]);
    const network = new FakeNetwork();
    let release = (): void => {};
    let isSending = false;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connect: FakeNetwork['connect'] = async (url) => {
      isSending = true;
      await waiting;
      return network.connect(url);
    };
    await withController(
      kube,
      async ({ controller }) => {
        await until(() => isSending);
        const closed = controller.close();
        kube.put(app({ name: 'too-late' }));
        release();
        await closed;
        assert.equal(network.requests.length, 1);
        assert.match(stateOf(kube) ?? '', /^\{"always:\[0\]\..*:w:":\d+\}$/);
      },
      { http: { env: {}, connect } },
    );
    await network.close();
  });

  it('looks at all applications again after a minute', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2024-05-01T10:00:00Z') });
    const annotations = { 'notifications.argoproj.io/subscribe.old.w': '' };
    const kube = new FakeKubernetes([
      configMap,
      app({ annotations, creationTimestamp: '2024-05-01T10:00:00Z' }),
    ]);
    await withController(kube, async ({ logs, network }) => {
      for (const minute of [1, 2]) {
        await until(() => countOf(logs, 'Processing completed') === minute);
        assert.equal(network.requests.length, 0);
        t.mock.timers.tick(60_000);
      }
      await until(() => stateOf(kube) !== undefined);
      assert.equal(network.requests.length, 1);
    });
  });

  it('sends a notification again when it could not remember it', async () => {
    const kube = new FakeKubernetes([configMap, app()]);
    kube.onRequest = (verb) => {
      if (verb === 'patch') throw new Error('no space left');
    };
    await withController(kube, async ({ logs, network }) => {
      await until(() => countOf(logs, 'Failed to patch resource: no space left') === 1);
      kube.onRequest = () => {};
      kube.put(app({ labels: { changed: 'yes' } }));
      await until(() => stateOf(kube) !== undefined);
      assert.equal(network.requests.length, 2);
    });
  });

  it('uses new settings at once', async () => {
    const kube = new FakeKubernetes([app()]);
    await withController(kube, async ({ logs, network }) => {
      await until(
        () => countOf(logs, "Failed to evaluate condition of trigger always: trigger 'always' is not") === 1,
      );
      kube.put(configMap);
      await until(() => countOf(logs, 'invalidated cache for resource in namespace: argocd') === 1);
      kube.put(app({ labels: { changed: 'yes' } }));
      await until(() => stateOf(kube) !== undefined);
      assert.equal(network.requests.length, 1);
    });
  });

  it('leaves applications without the wanted labels alone', async () => {
    const kube = new FakeKubernetes([configMap, app(), app({ name: 'red', labels: { team: 'red' } })]);
    await withController(
      kube,
      async ({ network }) => {
        await until(() => kube.writes.length === 1);
        assert.deepEqual(kube.writes, ['patch applications/argocd/red']);
        assert.equal(network.requests.length, 1);
      },
      { appLabelSelector: 'team=red' },
    );
  });
});

describe('the options in the environment', () => {
  it('has the defaults of the original', () => {
    const defaults = { applicationNamespaces: [], processors: 1, selfService: false };
    assert.deepEqual(notificationsOptionsFromEnv({}), defaults);
  });

  it('reads them', () => {
    const env = {
      ARGOCD_APPLICATION_NAMESPACES: 'a, team-*',
      ARGOCD_NOTIFICATION_CONTROLLER_PROCESSORS_COUNT: '4',
      ARGOCD_NOTIFICATION_CONTROLLER_SELF_SERVICE_NOTIFICATION_ENABLED: 'True',
    };
    const options = { applicationNamespaces: ['a', 'team-*'], processors: 4, selfService: true };
    assert.deepEqual(notificationsOptionsFromEnv(env), options);
  });

  it('ignores a number of processors that is not valid', () => {
    const env = { ARGOCD_NOTIFICATION_CONTROLLER_PROCESSORS_COUNT: '0' };
    assert.equal(notificationsOptionsFromEnv(env).processors, 1);
  });
});
