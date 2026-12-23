/**
 * Runs all tests that Argo CD has for its built-in scripts, with the assertions of `health_test.go` and
 * `custom_actions_test.go`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { diffResource } from '../../src/diff/index.ts';
import { getArray, getObject, getString, type JsonObject, parseJson, setPath } from '../../src/json/index.ts';
import { gvkOf, nameOf, namespaceOf } from '../../src/kube/types.ts';
import {
  executeHealthLua,
  executeResourceAction,
  executeResourceActionDiscovery,
  getHealthScript,
  getResourceAction,
  getResourceActionDiscovery,
  type ResourceAction,
} from '../../src/lua/index.ts';

interface HealthTest {
  tests: { inputPath: string; healthStatus: { status?: string; message?: string } | null }[];
}

interface ActionTest {
  discoveryTests?: { inputPath: string; result?: ResourceAction[] }[];
  actionTests?: {
    action: string;
    inputPath: string;
    expectedOutputPath?: string;
    expectedErrorMessage?: string;
    parameters?: Record<string, string>;
  }[];
}

const fixtures = parseJson(
  gunzipSync(readFileSync(path.join(import.meta.dirname, '../fixtures/lua/conformance.json.gz'))).toString(),
) as {
  health: Record<string, HealthTest>;
  actions: Record<string, ActionTest>;
  files: Record<string, unknown>;
};

function fixture(dir: string, name: string): unknown {
  const file = path.posix.join(dir, name);
  assert.ok(Object.hasOwn(fixtures.files, file), `missing fixture ${file}`);
  return structuredClone(fixtures.files[file]);
}

describe('built-in health checks', () => {
  for (const [dir, { tests }] of Object.entries(fixtures.health)) {
    it(dir, () => {
      assert.ok(tests.length > 0);
      for (const { inputPath, healthStatus } of tests) {
        const object = fixture(dir, inputPath) as JsonObject;
        const { script } = getHealthScript(object);
        const health = executeHealthLua(object, script, { useOpenLibs: true });
        const expected = healthStatus && { status: '', message: '', ...healthStatus };
        assert.deepEqual(health, expected, inputPath);
        assert.deepEqual(object, fixture(dir, inputPath), `${inputPath} was changed`);
      }
    });
  }
});

describe('built-in actions', () => {
  for (const [dir, { discoveryTests = [], actionTests = [] }] of Object.entries(fixtures.actions)) {
    for (const { inputPath, result: expected = [] } of discoveryTests) {
      it(`${dir}: discovery for ${inputPath}`, () => {
        const object = fixture(dir, inputPath) as JsonObject;
        const actions = executeResourceActionDiscovery(object, getResourceActionDiscovery(object), {
          useOpenLibs: true,
        });
        for (const action of actions) {
          const known = expected.map((entry) => JSON.stringify(canonicalAction(entry)));
          assert.ok(known.includes(JSON.stringify(canonicalAction(action))), JSON.stringify(action));
        }
      });
    }
    for (const test of actionTests) {
      it(`${dir}: ${test.action} for ${test.inputPath}`, () => runActionTest(dir, test));
    }
  }
});

/** The fields that Argo CD knows, with default values, in a fixed order. */
function canonicalAction({ name, params = [], disabled, iconClass, displayName }: ResourceAction): unknown {
  return [name, params.map((param) => param.name), disabled ?? false, iconClass ?? '', displayName ?? ''];
}

function runActionTest(dir: string, test: NonNullable<ActionTest['actionTests']>[number]): void {
  const source = fixture(dir, test.inputPath) as JsonObject;
  const { actionLua } = getResourceAction(source, test.action);
  const parameters = Object.fromEntries(
    Object.entries(test.parameters ?? {}).map(([name, value]) => [name, String(value)]),
  );
  if (test.expectedErrorMessage) {
    assert.throws(() => executeResourceAction(source, actionLua, parameters), {
      code: 'LUA_FAILED',
      message: test.expectedErrorMessage,
    });
    return;
  }
  const impacted = executeResourceAction(source, actionLua, parameters);
  assert.deepEqual(source, fixture(dir, test.inputPath), 'the source object was changed');
  const output = fixture(dir, test.expectedOutputPath!);
  const expectedObjects = Array.isArray(output)
    ? output.map((entry) => (entry as { unstructuredObj: JsonObject }).unstructuredObj)
    : [output as JsonObject];
  for (const { operation, resource } of impacted) {
    const expected = expectedObjects.find((candidate) => isSameResource(candidate, resource, source));
    assert.ok(expected, `unexpected ${gvkOf(resource).kind} ${nameOf(resource)}`);
    if (operation === 'patch') {
      assert.deepEqual(identity(resource), identity(source));
    } else if (operation === 'create' && ['Job', 'Workflow'].includes(gvkOf(resource).kind)) {
      // The name contains the time at which the action ran.
      setPath(resource, ['metadata', 'name'], nameOf(expected));
    }
    const { modified, normalizedLive, predictedLive } = diffResource(expected, resource, { normalize });
    if (modified) {
      assert.deepEqual(normalizedLive, predictedLive);
      assert.fail('the resource differs from the expected one');
    }
  }
}

const identity = (object: JsonObject): unknown => [gvkOf(object), nameOf(object), namespaceOf(object)];

function isSameResource(candidate: JsonObject, resource: JsonObject, source: JsonObject): boolean {
  const { kind } = gvkOf(resource);
  const from = gvkOf(source).kind;
  // The names of these resources start with the name of the source object.
  const isDerived =
    (kind === 'Job' && from === 'CronJob') ||
    (kind === 'Workflow' && (from === 'CronWorkflow' || from === 'WorkflowTemplate'));
  const hasName = isDerived
    ? nameOf(candidate).startsWith(nameOf(source))
    : nameOf(candidate) === nameOf(resource);
  return (
    hasName &&
    JSON.stringify(gvkOf(candidate)) === JSON.stringify(gvkOf(resource)) &&
    namespaceOf(candidate) === namespaceOf(resource)
  );
}

const TIME = '0001-01-01T00:00:00Z';
const ANNOTATIONS = ['metadata', 'annotations'];

const requestedAt = (object: JsonObject): void =>
  setPath(object, ANNOTATIONS, { 'reconcile.fluxcd.io/requestedAt': 'By Argo CD at: 0001-01-01T00:00:00' });
const forceSync = (object: JsonObject): void => setPath(object, ANNOTATIONS, { 'force-sync': TIME });
const restartedAt = (object: JsonObject): void =>
  setPath(object, ['spec', 'template', ...ANNOTATIONS], { 'kubectl.kubernetes.io/restartedAt': TIME });
const annotate = (object: JsonObject, annotations: JsonObject): void =>
  setPath(object, ANNOTATIONS, { ...getObject(object, ...ANNOTATIONS), ...annotations });
const reconcile = (object: JsonObject): void =>
  annotate(object, { 'reconcile.projectcapsule.dev/requestedAt': TIME });

/** Removes what depends on the time at which an action runs; a port of `testNormalizer`. */
const NORMALIZERS: Record<string, (object: JsonObject) => void> = {
  'batch/Job': (object) => {
    for (const condition of getArray(object, 'status', 'conditions')) {
      if (getString(condition, 'type') === 'FailureTarget') {
        (condition as JsonObject).lastTransitionTime = TIME;
      }
    }
  },
  'apps/DaemonSet': restartedAt,
  'apps/StatefulSet': restartedAt,
  'apps/Deployment': (object) => {
    restartedAt(object);
    setPath(object, ['status'], null);
    setPath(object, ['metadata', 'creationTimestamp'], null);
    setPath(object, ['metadata', 'generation'], null);
  },
  'argoproj.io/Rollout': (object) => setPath(object, ['spec', 'restartAt'], null),
  'argoproj.io/Workflow': (object) => {
    setPath(object, ['metadata', 'resourceVersion'], null);
    setPath(object, ['metadata', 'uid'], null);
    setPath(object, [...ANNOTATIONS, 'workflows.argoproj.io/scheduled-time'], null);
  },
  'external-secrets.io/ExternalSecret': forceSync,
  'external-secrets.io/PushSecret': forceSync,
  'postgresql.cnpg.io/Cluster': (object) => {
    annotate(object, { 'cnpg.io/reloadedAt': TIME, 'kubectl.kubernetes.io/restartedAt': TIME });
    setPath(object, ['status', 'targetPrimaryTimestamp'], null);
  },
  'helm.toolkit.fluxcd.io/HelmRelease': requestedAt,
  'source.toolkit.fluxcd.io/Bucket': requestedAt,
  'source.toolkit.fluxcd.io/GitRepository': requestedAt,
  'source.toolkit.fluxcd.io/HelmChart': requestedAt,
  'source.toolkit.fluxcd.io/HelmRepository': requestedAt,
  'source.toolkit.fluxcd.io/OCIRepository': requestedAt,
  'image.toolkit.fluxcd.io/ImageRepository': requestedAt,
  'image.toolkit.fluxcd.io/ImageUpdateAutomation': requestedAt,
  'kustomize.toolkit.fluxcd.io/Kustomization': requestedAt,
  'notification.toolkit.fluxcd.io/Receiver': requestedAt,
  'capsule.clastix.io/TenantResource': reconcile,
  'capsule.clastix.io/GlobalTenantResource': reconcile,
};

function normalize(object: JsonObject): JsonObject {
  const { group, kind } = gvkOf(object);
  NORMALIZERS[`${group}/${kind}`]?.(object);
  return object;
}

it('create-workflow sets the scheduled time to now', () => {
  const object = fixture('argoproj.io/CronWorkflow/actions', 'testdata/cronworkflow.yaml') as JsonObject;
  const before = Math.floor(Date.now() / 1000) * 1000;
  const [workflow] = executeResourceAction(object, getResourceAction(object, 'create-workflow').actionLua);
  const text = getString(workflow?.resource, ...ANNOTATIONS, 'workflows.argoproj.io/scheduled-time');
  assert.match(text, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Date.parse(text) >= before && Date.parse(text) <= Date.now());
});
