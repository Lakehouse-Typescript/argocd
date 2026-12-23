import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OracleCall } from '../../scripts/oracle.ts';
import { errorMessage } from '../../src/errors.ts';
import { cloneJson, type JsonObject } from '../../src/json/index.ts';
import {
  ANNOTATION_INSTALLATION_ID,
  ANNOTATION_KEY_APP_INSTANCE,
  appInstanceValueOf,
  buildAppInstanceValue,
  getAppInstance,
  getAppName,
  isOldTrackingMethod,
  LABEL_KEY_APP_INSTANCE,
  LABEL_KEY_LEGACY_APP_NAME,
  normalizeTracking,
  parseAppInstanceValue,
  removeAppInstance,
  setAppInstance,
  truncateLabel,
} from '../../src/tracking/index.ts';
import { originalAnswers } from '../support/conformance.ts';

const LONG_NAME = 'my-app-with-an-extremely-long-name-that-is-over-sixty-three-characters';
const BAD_ENDING = 'the-very-suspicious-name-with-precisely-sixty-three-characters-with-hyphen';
const HYPHENS = '-'.repeat(64);
const METHODS = ['label', 'annotation', 'annotation+label', '', 'unknown'];

const service: JsonObject = {
  kind: 'Service',
  apiVersion: 'v1',
  metadata: { name: 'my-service' },
  spec: { selector: { app: 'MyApp' }, ports: [{ protocol: 'TCP', port: 80, targetPort: 9376 }] },
};
const crd: JsonObject = {
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: { name: 'crontabs.stable.example.com', labels: { [LABEL_KEY_APP_INSTANCE]: 'my-app' } },
};
const workload = (apiVersion: string, kind: string, spec: unknown): JsonObject => ({
  apiVersion,
  kind,
  metadata: { name: 'guestbook', namespace: 'web', labels: { app: 'guestbook' } },
  spec,
});
const template = { metadata: { labels: { app: 'guestbook' } }, spec: { containers: [] } };
const withMetadata = (metadata: unknown): JsonObject => ({ ...service, metadata });

const objects: JsonObject[] = [
  service,
  crd,
  workload('apps/v1', 'Deployment', { template }),
  workload('apps/v1beta1', 'Deployment', { template }),
  workload('extensions/v1beta1', 'Deployment', { template, selector: {} }),
  workload('extensions/v1beta1', 'DaemonSet', { template, selector: { matchLabels: { app: 'x' } } }),
  workload('apps/v1', 'StatefulSet', {}),
  workload('batch/v1', 'Job', { template: { spec: {} } }),
  workload('batch/v1', 'CronJob', { template }),
  workload('apps/v1', 'Deployment', { template: 'text' }),
  workload('apps/v1', 'Deployment', { template: { metadata: { labels: 3 } } }),
  withMetadata({ name: 'x', annotations: { a: 1 }, labels: { a: 1.5 } }),
  withMetadata({ name: 'x', namespace: 'n', annotations: ['a'], labels: { a: { b: [true, null] } } }),
  withMetadata({ name: 'x', annotations: null, labels: null }),
  withMetadata({ name: 'x', annotations: {}, labels: {} }),
  withMetadata({
    name: 'a:b',
    namespace: 'n',
    annotations: { [ANNOTATION_KEY_APP_INSTANCE]: 'other:apps/Deployment:n/x', keep: 'me' },
    labels: { [LABEL_KEY_APP_INSTANCE]: 'chart-release', keep: 'me' },
  }),
  withMetadata({
    name: 'x',
    annotations: { [ANNOTATION_KEY_APP_INSTANCE]: 'broken', [ANNOTATION_INSTALLATION_ID]: 'id-1' },
  }),
  withMetadata({
    name: 'x',
    annotations: { [ANNOTATION_KEY_APP_INSTANCE]: 'app:/Service:/x', [ANNOTATION_INSTALLATION_ID]: 'id-1' },
  }),
];

const outcome = (action: () => unknown): { result?: unknown; error?: string } => {
  try {
    return { result: action() ?? null };
  } catch (error) {
    return { result: null, error: errorMessage(error) };
  }
};

test('tracking information is written, read, removed and normalised like the original does it', () => {
  const calls: OracleCall[] = [];
  const ours: (() => unknown)[] = [];
  const add = (op: string, p: unknown, run: () => unknown): void => {
    calls.push({ op, p });
    ours.push(run);
  };
  for (const object of objects) {
    for (const method of METHODS) {
      for (const key of [LABEL_KEY_APP_INSTANCE, LABEL_KEY_LEGACY_APP_NAME]) {
        for (const installation of ['', 'id-1']) {
          for (const app of ['my-app', LONG_NAME, BAD_ENDING, HYPHENS]) {
            const p = { object, key, app, namespace: 'default', method, installation };
            add('tracking.set', p, () =>
              setAppInstance(object, {
                labelKey: key,
                appName: app,
                namespace: 'default',
                trackingMethod: method,
                installationId: installation,
              }),
            );
          }
          add('tracking.get', { object, key, method, installation }, () => {
            const instance = getAppInstance(object, method, installation);
            return {
              name: getAppName(object, key, method, installation),
              instance: instance
                ? {
                    ApplicationName: instance.applicationName,
                    Group: instance.group,
                    Kind: instance.kind,
                    Namespace: instance.namespace,
                    Name: instance.name,
                  }
                : null,
            };
          });
        }
        for (const config of objects) {
          add('tracking.normalize', { object, config, key, method }, () =>
            normalizeTracking(config, object, key, method),
          );
        }
      }
      add('tracking.remove', { object, method }, () => removeAppInstance(object, method));
    }
  }
  const before = cloneJson(objects);
  const expected = originalAnswers('tracking/objects', calls, '/opt/oracle/bin/oracle-repo');
  for (const [index, run] of ours.entries()) {
    assert.deepEqual(outcome(run), expected[index], JSON.stringify(calls[index]));
  }
  assert.deepEqual(objects, before, 'the arguments must not change');
});

test('tracking ids are parsed like the original', () => {
  const texts = [
    'app:<group>/<kind>:<namespace>/<name>',
    'app:<group>/<kind>:<namespace>/<name>:<colon>',
    'app',
    'app;group/kind/ns',
    'app:group/kind:test/ns',
    'app:group/kind/x:test/ns',
    'app:group/kind:test/ns/x',
    'app:/kind:/name',
    'app::',
    ':/:/',
    '',
  ];
  const calls = texts.map((text) => ({ op: 'tracking.parse', p: text }));
  const expected = originalAnswers('tracking/parse', calls, '/opt/oracle/bin/oracle-repo');
  for (const [index, text] of texts.entries()) {
    const { result, error } = outcome(() => parseAppInstanceValue(text));
    assert.equal(error, expected[index]?.error, text);
    if (error !== undefined) continue;
    const value = parseAppInstanceValue(text);
    assert.deepEqual(result, value);
    assert.equal(buildAppInstanceValue(value), text);
  }
});

test('labels are cut like the original', () => {
  const texts = [
    'my-app',
    LONG_NAME,
    BAD_ENDING,
    HYPHENS,
    `a${HYPHENS}`,
    'ä'.repeat(40),
    `${'a'.repeat(62)}ä`,
  ];
  const calls = texts.map((text) => ({ op: 'tracking.truncate', p: text }));
  const expected = originalAnswers('tracking/truncate', calls, '/opt/oracle/bin/oracle-repo');
  for (const [index, text] of texts.entries()) {
    const { result, error } = outcome(() => truncateLabel(text));
    assert.deepEqual({ result: result ?? '', error }, { error: undefined, ...expected[index] }, text);
  }
});

test('an object without a namespace is tracked in the destination namespace', () => {
  assert.deepEqual(appInstanceValueOf(service, 'my-app', 'default'), {
    applicationName: 'my-app',
    group: '',
    kind: 'Service',
    namespace: 'default',
    name: 'my-service',
  });
  assert.deepEqual(['', 'label', 'annotation'].map(isOldTrackingMethod), [true, true, false]);
});
