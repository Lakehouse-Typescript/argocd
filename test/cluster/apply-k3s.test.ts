/** Runs the same writes through the original and through this package, and compares messages and stored objects. */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ResourceOperations } from '../../src/cluster/apply.ts';
import type { KubeClient } from '../../src/cluster/client.ts';
import { errorMessage } from '../../src/errors.ts';
import {
  cloneJson,
  compareStrings,
  getArray,
  isObject,
  parseJson,
  stringifyJson,
} from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { gvkOf, nameOf, namespaceOf } from '../../src/kube/types.ts';
import type { ApplyOptions } from '../../src/sync/types.ts';
import { originalAnswers } from '../support/conformance.ts';
import { type Step, scenarios } from './support/apply-scenarios.ts';
import {
  CLUSTER_ORACLE,
  clusterClient,
  createNamespace,
  deleteNamespace,
  needsCluster,
} from './support/k3s.ts';

const ORACLE = 'cluster-oracle';
const OURS = 'cluster-ours';
const CLUSTER_TYPES = [
  { group: 'scheduling.k8s.io', version: 'v1', name: 'priorityclasses', namespaced: false },
  { group: 'rbac.authorization.k8s.io', version: 'v1', name: 'clusterroles', namespaced: false },
  { group: 'apiregistration.k8s.io', version: 'v1', name: 'apiservices', namespaced: false },
  { group: 'apiextensions.k8s.io', version: 'v1', name: 'customresourcedefinitions', namespaced: false },
];
/** What the names of cluster-wide objects of this test look like. */
const isOwnName = (name: string): boolean =>
  [ORACLE, OURS].some((own) => new RegExp(`(^|\\.)${own}[-.]`).test(name));

/** What one step did: its message or error, and the object afterwards. */
type Outcome = { message: string; stored: unknown };
/** Stands for objects without a name or namespace, which cannot be read. */
const UNREADABLE = 'cannot be read';

describe('apply, create, replace and update on a real cluster', needsCluster, () => {
  let client: KubeClient;
  let operations: ResourceOperations;

  /** Everything that an earlier run may have left behind. */
  const cleanUp = async (): Promise<void> => {
    await Promise.all([ORACLE, OURS].map((name) => deleteNamespace(client, name)));
    for (const type of CLUSTER_TYPES)
      for (const { metadata: { name = '' } = {} } of (await client.list(type)).items)
        if (isOwnName(name)) {
          await client.patch(type, name, 'merge', { metadata: { finalizers: null } });
          await client.delete(type, name);
        }
  };

  before(async () => {
    // The name of the program becomes the field manager of creates and updates.
    client = clusterClient({ userAgent: 'oracle-cluster', qps: 1000 });
    operations = new ResourceOperations(client);
    await cleanUp();
    await Promise.all([ORACLE, OURS].map((name) => createNamespace(client, name)));
  });
  after(async () => {
    await cleanUp();
    client.close();
  });

  const steps = scenarios.flatMap(({ steps }) => steps);
  let expected: Outcome[] = [];
  test('asks the original', () => {
    const calls = steps.flatMap(({ op, object: template, ourMessage: _, ...options }) => {
      const object = inNamespace(ORACLE, template);
      return [
        { op, p: { ...defaults(options), object } },
        { op: 'get', p: { object } },
      ];
    });
    const answers = originalAnswers('cluster/apply', calls, CLUSTER_ORACLE);
    expected = steps.map((step, index) => {
      const [answer, stored] = [answers[2 * index], answers[2 * index + 1]];
      return normalize(ORACLE, {
        message: step.ourMessage ?? answer?.error ?? (answer?.result as string),
        stored: isUnreadable(step.object) ? UNREADABLE : (stored?.error ?? stored?.result),
      });
    });
  });

  let index = 0;
  for (const scenario of scenarios) {
    const first = index;
    index += scenario.steps.length;
    test(scenario.name, async () => {
      for (const [offset, step] of scenario.steps.entries()) {
        const actual = normalize(OURS, await runStep(operations, inNamespace(OURS, step)));
        assert.deepEqual(actual, expected[first + offset], `step ${offset + 1}: ${step.op}`);
      }
    });
  }
});

const defaults = (options: Partial<ApplyOptions>): ApplyOptions => ({
  dryRun: 'none',
  force: false,
  validate: false,
  serverSide: false,
  manager: 'argocd-controller',
  ...options,
});

const isUnreadable = (object: KubernetesObject): boolean =>
  nameOf(object) === '' || namespaceOf(object) === '';

async function runStep(
  operations: ResourceOperations,
  { op, object, ourMessage: _, ...rest }: Step,
): Promise<Outcome> {
  const options = defaults(rest);
  const act = async (): Promise<string> => {
    if (op === 'update') await operations.update(object, options);
    else if (op === 'createObject') await operations.createObject(object);
    else return operations[op](object, options);
    return '';
  };
  const message = await act().catch(errorMessage);
  if (isUnreadable(object)) return { message, stored: UNREADABLE };
  const stored = await operations.get(gvkOf(object), nameOf(object), namespaceOf(object)).catch(errorMessage);
  return { message, stored };
}

/** Objects of the scenarios name the namespace `NAMESPACE`. */
const inNamespace = <T>(namespace: string, value: T): T =>
  parseJson(stringifyJson(value).replaceAll('NAMESPACE', namespace)) as T;

/** Removes what differs between two runs: names of namespaces and files, times, versions and identifiers. */
function normalize(namespace: string, { message, stored }: Outcome): Outcome {
  const clean = (text: string): string =>
    text
      .replaceAll(namespace, 'NAMESPACE')
      .replace(/"\/(dev\/shm|tmp)\/\d+"/g, '"manifest"')
      .replace(/\b(generated-)[a-z0-9]{5}\b/g, '$1xxxxx')
      .replace(/^current:\n.*$/m, 'current:')
      .replace(/in struct \S+\.(\w+)/, 'in struct $1');
  if (typeof stored === 'string') return { message: clean(message), stored: clean(stored) };
  const object = cloneJson(stored) as KubernetesObject;
  const { metadata, spec } = object;
  delete object.status;
  if (isObject(spec)) {
    delete spec.clusterIP;
    delete spec.clusterIPs;
    for (const port of getArray(spec, 'ports')) if (isObject(port) && port.nodePort) port.nodePort = 30000;
  }
  if (metadata) {
    delete metadata.uid;
    delete metadata.resourceVersion;
    delete metadata.creationTimestamp;
    if (metadata.deletionTimestamp) metadata.deletionTimestamp = 'some time';
    delete metadata.annotations?.['deployment.kubernetes.io/revision'];
    if (Object.keys(metadata.annotations ?? {}).length === 0) delete metadata.annotations;
    // The server sorts entries by time.
    metadata.managedFields = (metadata.managedFields ?? [])
      .filter((entry) => entry.manager !== 'k3s')
      .map(({ time: _time, ...entry }) => entry)
      .sort((a, b) => compareStrings(`${a.manager} ${a.operation}`, `${b.manager} ${b.operation}`));
  }
  return { message: clean(message), stored: parseJson(clean(stringifyJson(object))) };
}
