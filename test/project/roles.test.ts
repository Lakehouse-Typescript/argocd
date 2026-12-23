/** Tokens of roles, and the events about what happens to projects and applications. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, ApplicationSet, AppProject, ResourceNode } from '../../src/api/types.ts';
import { isObject, type JsonObject } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { createLogger } from '../../src/log.ts';
import {
  type AuditEvent,
  AuditLogger,
  getJwtToken,
  getJwtTokenFromSpec,
  normalizePolicies,
  removeJwtToken,
  validateJwtTokenId,
} from '../../src/project/index.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { compact } from '../settings/recorded.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const random = new Random(SEED);

const randomTokens = (): { iat: number; id?: string }[] =>
  Array.from({ length: random.int(4) }, () => ({
    iat: 1 + random.int(4),
    ...(random.chance(0.6) && { id: `token-${random.int(3)}` }),
  }));

function randomProject(): AppProject {
  const names = ['dev', 'ops', '__proto__'].filter(() => random.chance(0.7));
  const policies = [
    'p, proj:demo:dev, applications, get, demo/*, allow',
    'p,proj:demo:dev ,applications,  sync,demo/*,allow',
    ',x',
    'a',
    '',
  ];
  return {
    metadata: { name: 'demo' },
    spec: {
      roles: names.map((name) => ({
        name,
        policies: policies.filter(() => random.chance(0.4)),
        ...(random.chance(0.8) && { jwtTokens: randomTokens() }),
      })),
    },
    status: {
      jwtTokensByRole: Object.fromEntries(names.map((name) => [name, { items: randomTokens() }])),
    },
  } as AppProject;
}

test('tokens of roles are found, checked and removed like in the original', () => {
  const cases = Array.from({ length: 1500 }, () => ({
    Project: randomProject(),
    Role: random.pick(['dev', 'dev', 'ops', '__proto__', 'missing', 'constructor']),
    ID: random.pick(['token-0', 'token-1', 'other', '']),
    IssuedAt: random.int(6),
  }));
  const answers = originalAnswers(
    'project/role-tokens',
    cases.map((p) => ({ op: 'roleTokens', p })),
    ORACLE,
  );
  for (const [index, { Project, Role, ID, IssuedAt }] of cases.entries()) {
    const selector = { id: ID, issuedAt: IssuedAt };
    const result = (work: () => unknown): unknown => {
      try {
        return work();
      } catch (error) {
        return causeText(error);
      }
    };
    const ours = {
      inSpec: result(() => getJwtTokenFromSpec(Project, Role, selector)),
      valid: result(() => getJwtToken(Project, Role, selector)),
      isNew: result(() => {
        validateJwtTokenId(Project, Role, ID);
        return true;
      }),
      removed: result(() => normalizePolicies(removeJwtToken(Project, Role, selector))),
    };
    const theirs = answers[index]?.result;
    assert.deepEqual(compact(ours), compact(theirs), JSON.stringify(cases[index]));
  }
});

const METADATA = { name: 'guestbook', namespace: 'apps', resourceVersion: '5', uid: 'a-b-c' };

interface AuditCase {
  readonly App?: Application;
  readonly AppSet?: ApplicationSet;
  readonly Project?: AppProject;
  readonly Resource?: ResourceNode;
  readonly Enabled: string[];
  readonly Reason: string;
  readonly Type: string;
  readonly User: string;
  readonly Labels?: Record<string, string>;
}

const SUBJECTS: Partial<AuditCase>[] = [
  {
    App: {
      metadata: METADATA,
      spec: { project: 'default', destination: { server: 'https://127.0.0.1:6443', namespace: 'testns' } },
    } as Application,
  },
  { App: { metadata: { name: 'x' }, spec: { project: '', destination: { name: 'prod' } } } as Application },
  { AppSet: { metadata: METADATA, spec: {} } as ApplicationSet },
  { Project: { metadata: METADATA, spec: {} } as AppProject },
  {
    Resource: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'web', namespace: 'prod', uid: 'u' },
  },
  { Resource: { version: 'v1', kind: 'Service', name: 'web', namespace: 'prod' } },
  { Resource: { group: 'rbac.authorization.k8s.io', version: 'v1', kind: 'ClusterRole', name: 'admin' } },
];

const IGNORED = ['apiVersion', 'kind', 'firstTimestamp', 'lastTimestamp', 'eventTime', 'managedFields'];
const IGNORED_FIELDS = new Set([...IGNORED, 'reportingComponent', 'reportingInstance']);

const known = (object: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([name]) => !IGNORED_FIELDS.has(name)));

/** An event without its random name, its time and what only the fake cluster of the original adds. */
function comparable(event: JsonObject): unknown {
  assert.equal(event['firstTimestamp'], event['lastTimestamp']);
  const metadata = isObject(event['metadata']) ? known(event['metadata']) : {};
  const name = String(metadata['name']);
  assert.match(name, /^[\w-]+\.[0-9a-f]{16}$/);
  return compact({ ...known(event), metadata: { ...metadata, name: name.replace(/\..*/, '') } });
}

test('events have the content that they have in the original', async () => {
  const reasons = ['ResourceUpdated', 'OperationStarted'];
  const lists = [['all'], ['none'], reasons.slice(1), ['none', ...reasons], ['ResourceUpdated', 'all'], []];
  const cases = SUBJECTS.flatMap((subject) =>
    lists.flatMap((Enabled) =>
      ['', 'admin'].map(
        (User): AuditCase => ({
          ...subject,
          Enabled,
          User,
          Reason: 'OperationStarted',
          Type: 'Normal',
          ...(random.chance(0.5) && { Labels: { team: 'web' } }),
        }),
      ),
    ),
  );
  const answers = originalAnswers(
    'project/events',
    cases.map((p) => ({ op: 'audit', p })),
    ORACLE,
  );
  for (const [index, input] of cases.entries()) {
    const created: KubernetesObject[] = [];
    const logger = new AuditLogger({
      namespace: 'argocd',
      component: 'argocd-server',
      enabledReasons: input.Enabled,
      createEvent: async (event) => created.push(event),
    });
    const event = {
      type: input.Type,
      reason: input.Reason,
      message: 'a message',
      user: input.User,
      ...(input.App && input.Labels && { labels: input.Labels }),
    } as AuditEvent;
    if (input.App) await logger.logAppEvent(input.App, event);
    else if (input.AppSet) await logger.logAppSetEvent(input.AppSet, event);
    else if (input.Project) await logger.logAppProjEvent(input.Project, event);
    else if (input.Resource) await logger.logResourceEvent(input.Resource, event);
    const theirs = (answers[index]?.result ?? []) as JsonObject[];
    assert.deepEqual(created.map(comparable), theirs.map(comparable), JSON.stringify(input));
  }
});

test('an event that cannot be stored is logged and does no harm', async () => {
  const lines: string[] = [];
  const logger = new AuditLogger({
    namespace: 'argocd',
    component: 'argocd-server',
    createEvent: () => Promise.reject(new Error('forbidden')),
    logger: createLogger({ write: (line) => void lines.push(line) }),
  });
  const project = { metadata: METADATA, spec: {} } as AppProject;
  await logger.logAppProjEvent(project, { type: 'Normal', reason: 'ResourceDeleted', message: 'gone' });
  assert.match(lines[0] ?? '', /gone/);
  assert.match(lines[1] ?? '', /Unable to create audit event: forbidden/);
});
