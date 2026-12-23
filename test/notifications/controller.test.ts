/** The controller: what it sends, remembers, counts and logs, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Application } from '../../src/api/types.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import { NotificationsController } from '../../src/notifications/controller.ts';
import { isSyncStatusRefreshed } from '../../src/notifications/sync-status.ts';
import { FakeKubernetes } from '../applicationset/fake-kubernetes.ts';
import { originalAnswers } from '../support/conformance.ts';
import { githubToken, normalizeRequest, privateKey } from './service-cases.ts';
import {
  FakeNetwork,
  type FakeResponse,
  forOracle,
  guestbook,
  type LogLine,
  ORACLE,
  type RecordedRequest,
  recordingLogger,
  repositoriesOf,
  surroundings,
  type World,
} from './support.ts';

interface Scenario {
  name: string;
  /** Settings by namespace. */
  configs?: Record<string, Record<string, string>>;
  apps: KubernetesObject[];
  /** Applications that change later, step by step. */
  updates?: KubernetesObject[][];
  namespaces?: string[];
  selfService?: boolean;
  projects?: Record<string, KubernetesObject>;
  responses?: FakeResponse[];
}

const PREFIX = 'notifications.argoproj.io';
const NOTIFIED = `notified.${PREFIX}`;

/** An application with some annotations and changes. */
const app = (annotations: Record<string, string>, more: Record<string, object> = {}): KubernetesObject => ({
  ...guestbook,
  ...more,
  metadata: { ...guestbook.metadata, uid: 'u', annotations, ...more['metadata'] },
  status: {
    ...guestbook.status,
    reconciledAt: '2024-05-01T10:02:00Z',
    ...more['status'],
  },
});
const inNamespace = (namespace: string): Record<string, object> => ({ metadata: { namespace } });
const degraded = { status: { health: { status: 'Degraded' } } };

const SETTINGS = {
  'service.webhook.w': 'url: http://hooks.example.com/w',
  'service.webhook.w2': 'url: http://hooks.example.com/w2',
  'template.t':
    'webhook:\n  w: {method: POST, body: "{{.app.metadata.name}} {{.app.status.health.status}}"}\n  w2: {method: PUT, path: /2, body: "{{.recipient}}"}',
  'template.other': 'webhook:\n  w: {method: POST, body: "other"}',
  'trigger.degraded': '- when: app.status.health.status == "Degraded"\n  send: [t]',
  'trigger.healthy': '- when: app.status.health.status == "Healthy"\n  send: [t]',
  'trigger.deployed':
    '- when: app.status.sync.status == "Synced"\n  oncePer: app.status.sync.revision\n  send: [t, other]',
  'trigger.two': '- when: "true"\n  send: [t]\n- when: "false"\n  send: [other]',
  'trigger.broken': '- when: app.missing.field == 1\n  send: [t]',
  'trigger.badTemplate': '- when: "true"\n  send: [missing]',
};
const argocd = (more: Record<string, string> = {}): Record<string, Record<string, string>> => ({
  argocd: { ...SETTINGS, ...more },
});
const subscribe = (trigger: string, service = 'w', recipient = ''): Record<string, string> => ({
  [`${PREFIX}/subscribe.${trigger}.${service}`]: recipient,
});
const project = (annotations: Record<string, string>): Record<string, KubernetesObject> => ({
  default: {
    ...surroundings.projects.default,
    metadata: { name: 'default', namespace: 'argocd', annotations },
  },
});
const revision = (value: string): Record<string, object> => ({
  status: { sync: { status: 'Synced', revision: value } },
});

const SCENARIOS: Scenario[] = [
  { name: 'no subscription', apps: [app({ note: 'x' })] },
  { name: 'subscription', apps: [app(subscribe('healthy'))] },
  { name: 'condition that is false', apps: [app(subscribe('degraded'))] },
  {
    name: 'condition that changes',
    apps: [app(subscribe('degraded'))],
    updates: [
      [app(subscribe('degraded'), degraded)],
      [app(subscribe('degraded'))],
      [app(subscribe('degraded'), degraded)],
    ],
  },
  {
    name: 'once per revision',
    apps: [app(subscribe('deployed'))],
    updates: [
      [app(subscribe('deployed'), { status: { sync: { status: 'OutOfSync' } } })],
      [app(subscribe('deployed'))],
      [app(subscribe('deployed'), revision('b'.repeat(40)))],
    ],
  },
  { name: 'two conditions', apps: [app(subscribe('two'))] },
  { name: 'several recipients', apps: [app(subscribe('healthy', 'w2', 'a;b; c'))] },
  {
    name: 'several subscriptions',
    apps: [app({ ...subscribe('healthy'), ...subscribe('deployed', 'w2', 'x') })],
  },
  { name: 'unknown trigger', apps: [app(subscribe('nothing'))] },
  { name: 'unknown service', apps: [app(subscribe('healthy', 'nothing', 'r'))] },
  { name: 'unknown template', apps: [app(subscribe('badTemplate'))] },
  { name: 'condition that fails', apps: [app(subscribe('broken'))] },
  {
    name: 'request that fails',
    configs: argocd({ 'service.webhook.w': 'url: http://hooks.example.com/w\nretryMax: 0' }),
    apps: [app(subscribe('healthy'))],
    responses: [{ status: 400, body: 'no' }, { status: 200 }],
    updates: [[app(subscribe('healthy'), { metadata: { labels: { changed: 'yes' } } })]],
  },
  {
    name: 'too many statuses of a commit',
    configs: argocd({
      'service.github': JSON.stringify({ appID: 1, installationID: 2, privateKey }),
      'template.status': 'github: {status: {state: success, label: l}}',
      'trigger.status': '- when: "true"\n  send: [status]',
    }),
    apps: [app(subscribe('status', 'github'))],
    responses: [githubToken, { status: 422, body: '{}' }],
  },
  {
    name: 'invalid settings',
    configs: argocd({ 'trigger.x': '- when: "a ="' }),
    apps: [app(subscribe('healthy'))],
  },
  { name: 'no settings', configs: {}, apps: [app(subscribe('healthy'))] },
  {
    name: 'default triggers',
    configs: argocd({ defaultTriggers: '[healthy]' }),
    apps: [app({ [`${PREFIX}/subscribe.w`]: '' })],
  },
  {
    name: 'subscription in the settings',
    configs: argocd({
      subscriptions: '- recipients: ["w2:all"]\n  triggers: [healthy]\n  selector: team=blue',
    }),
    apps: [app({}), app({}, { metadata: { name: 'other', uid: 'v', labels: { team: 'red' } } })],
  },
  {
    name: 'subscription of the project',
    projects: project(subscribe('healthy', 'w2', 'from-project')),
    apps: [app({})],
  },
  {
    name: 'legacy subscription of the project',
    projects: project({ 'healthy.recipients.argocd-notifications.argoproj.io': 'w2:legacy' }),
    apps: [app({ 'healthy.recipients.argocd-notifications.argoproj.io': 'w2:ignored' })],
  },
  {
    name: 'state of an earlier run',
    apps: [
      app({
        ...subscribe('healthy'),
        [NOTIFIED]: JSON.stringify({ 'old:key': 1700000000, 'healthy:[0].x:w:': 1700000001 }),
      }),
    ],
  },
  { name: 'state that is not valid', apps: [app({ ...subscribe('degraded'), [NOTIFIED]: '{' })] },
  {
    name: 'operation that has just ended',
    apps: [app(subscribe('healthy'), { status: { reconciledAt: '2024-05-01T10:00:30Z' } })],
    updates: [[app(subscribe('healthy'))]],
  },
  {
    name: 'applications in other namespaces',
    namespaces: ['team-*'],
    apps: [
      app(subscribe('healthy')),
      app(subscribe('healthy'), inNamespace('team-a')),
      app(subscribe('healthy'), inNamespace('elsewhere')),
    ],
    updates: [[app(subscribe('degraded'), inNamespace('elsewhere'))]],
  },
  {
    name: 'settings of users',
    selfService: true,
    namespaces: ['team-a'],
    configs: {
      ...argocd(),
      'team-a': {
        'service.webhook.w': 'url: http://hooks.example.com/team',
        'template.t': 'webhook: {w: {method: POST, body: team}}',
        'trigger.healthy': SETTINGS['trigger.healthy'],
      },
    },
    apps: [app(subscribe('healthy')), app(subscribe('healthy'), inNamespace('team-a'))],
  },
  {
    name: 'invalid settings of users',
    selfService: true,
    namespaces: ['team-a'],
    configs: { ...argocd(), 'team-a': { 'trigger.x': '- when: "a ="' } },
    apps: [app(subscribe('healthy'), inNamespace('team-a'))],
  },
  {
    name: 'namespace without settings',
    selfService: true,
    namespaces: ['team-a'],
    apps: [app(subscribe('healthy'), inNamespace('team-a'))],
  },
  {
    name: 'secrets with settings of users',
    selfService: true,
    configs: argocd({ 'template.t': 'webhook: {w: {method: POST, body: "a{{.secrets.token}}"}}' }),
    apps: [app(subscribe('healthy'))],
  },
];

interface Result {
  requests: RecordedRequest[] | null;
  phases: { name: string; annotations: Record<string, string> | null }[][];
  metrics: string[];
  logs: LogLine[];
}

const worldOf = ({ selfService = false, projects }: Scenario): World => ({
  ...surroundings,
  ...(projects ? { projects } : {}),
  selfService,
  data: {},
  app: guestbook,
});

const nameOf = ({ metadata }: KubernetesObject): string => `${metadata?.namespace}/${metadata?.name}`;

async function runScenario(scenario: Scenario): Promise<Result> {
  const { apps, updates = [], configs = argocd(), namespaces = [], responses = [] } = scenario;
  const { projects = surroundings.projects } = scenario;
  const world = worldOf(scenario);
  const settings = Object.entries(configs).map(([namespace, data]) => ({
    kind: 'ConfigMap',
    metadata: { name: 'argocd-notifications-cm', namespace },
    data,
  }));
  const secret = {
    kind: 'Secret',
    metadata: { name: 'argocd-notifications-secret', namespace: 'argocd' },
    stringData: world.secret,
  };
  const kube = new FakeKubernetes([secret, ...settings, ...Object.values(projects), ...apps]);
  const network = new FakeNetwork(responses);
  const logs: LogLine[] = [];
  const settle = async (): Promise<Result['phases'][number]> => {
    for (let before = -1, quiet = 0; quiet < 4; ) {
      await sleep(10);
      quiet = logs.length === before ? quiet + 1 : 0;
      before = logs.length;
    }
    return kube
      .all('applications')
      .map((object) => ({ name: nameOf(object), annotations: object.metadata?.annotations ?? null }));
  };
  const controller = await NotificationsController.start({
    kube,
    namespace: 'argocd',
    applicationNamespaces: namespaces,
    selfService: world.selfService ?? false,
    ...repositoriesOf(world),
    http: { env: {}, connect: network.connect },
    logger: recordingLogger(logs),
  });
  try {
    const phases = [await settle()];
    for (const step of updates) {
      for (const update of step) {
        const live = kube.all('applications').find((object) => nameOf(object) === nameOf(update));
        const state = live?.metadata?.annotations?.[NOTIFIED];
        const annotations = { ...update.metadata?.annotations, ...(state ? { [NOTIFIED]: state } : {}) };
        kube.put({ ...update, metadata: { ...update.metadata, annotations } });
      }
      phases.push(await settle());
    }
    const metrics = controller.metrics
      .render()
      .split('\n')
      .filter((line) => /^[^#]/.test(line));
    return { requests: network.requests, phases, logs, metrics };
  } finally {
    await controller.close();
    await network.close();
  }
}

const sorted = <T>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/** Leaves out what depends on the time, and the order that is random in the original. */
function normalize({ requests, phases, metrics, logs }: Result, hasSelfService: boolean): object {
  const lines = logs.map(({ level, msg }) => {
    // The original prints the whole request.
    const text = msg.replace(/request to \{.*? (http:\/\/[^/]*)\S* \S+\}/, 'request to $1');
    return `${level}: ${text}`;
  });
  // The first of these depend on what the original has read when; the second comes from the scenario before. The last
  // has a destination without a service, which the original sometimes invents for other annotations.
  const known = lines.filter(
    (line) => !/: (?:invalidated cache|Controller has stopped)| '?\{ \}'? /.test(line),
  );
  return {
    requests: sorted((requests ?? []).map(normalizeRequest)),
    phases: phases.map((phase) => sorted(phase.map(normalizeApp))),
    // With settings of users, there are two patches, after which the original can look one or two times again.
    metrics: sorted(
      metrics
        .map(normalizeMetric)
        .filter((line) => !/service= /.test(line) && !(hasSelfService && /_eval_/.test(line))),
    ),
    logs: hasSelfService ? sorted([...new Set(known)]) : sorted(known),
  };
}

function normalizeApp({ name, annotations }: Result['phases'][number][number]): object {
  const state = annotations?.[NOTIFIED];
  if (!state?.endsWith('}')) return { name, annotations: annotations ?? {} };
  const entries = Object.entries(JSON.parse(state) as Record<string, number>);
  const times = entries.map(([key, time]) => [key, time > 1_710_000_000 ? 'now' : time]);
  return { name, annotations: { ...annotations, [NOTIFIED]: sorted(times) } };
}

/** The labels of the original come without quotes. */
const normalizeMetric = (line: string): string => {
  const words = line.replace(/[{,]([a-z]+)="([^"]*)"/g, ' $1=$2').replace('}', '');
  return words.split(' ').sort().join(' ');
};

describe('the controller', () => {
  const expected = originalAnswers(
    'notifications/controller',
    SCENARIOS.map((scenario) => ({
      op: 'controller',
      p: {
        world: forOracle(worldOf(scenario)),
        apps: scenario.apps,
        updates: scenario.updates ?? [],
        namespaces: scenario.namespaces ?? [],
        configs: scenario.configs ?? argocd(),
        responses: scenario.responses ?? [],
      },
    })),
    ORACLE,
  );
  for (const [index, scenario] of SCENARIOS.entries()) {
    it(scenario.name, async () => {
      const { result, error } = expected[index] ?? {};
      assert.equal(error, undefined);
      const { selfService = false } = scenario;
      const actual = await runScenario(scenario);
      assert.deepEqual(normalize(actual, selfService), normalize(result as Result, selfService));
    });
  }
});

describe('the sync status after an operation', () => {
  const TIMES = [
    '2024-05-01T10:00:00Z',
    '2024-05-01T10:00:00.5Z',
    '2024-05-01T12:00:00+02:00',
    '2024-05-01',
    '',
    undefined,
  ];
  const operations = [undefined, {}, { phase: 1 }, { phase: 'Running' }, { phase: 'Failed' }];
  const statuses: object[] = [
    ...operations.map((operationState) => ({ operationState })),
    ...TIMES.flatMap((finishedAt) =>
      TIMES.flatMap((reconciledAt) =>
        TIMES.map((observedAt) => ({
          operationState: { phase: 'Succeeded', finishedAt },
          reconciledAt,
          observedAt,
        })),
      ),
    ),
  ];
  const apps = statuses.map((status) => ({ ...guestbook, status }));
  const expected = originalAnswers(
    'notifications/sync-status',
    apps.map((p) => ({ op: 'refreshed', p })),
    ORACLE,
  );
  it('is like in the original', () => {
    const actual = apps.map((object) => ({
      result: isSyncStatusRefreshed(object as object as Application, silentLogger),
    }));
    assert.deepEqual(actual, expected);
  });
});
