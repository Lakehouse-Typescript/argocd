/** Random pairs of a wanted and a live object, with rules for what to ignore in them. */
import type { ResourceIgnoreDifferences } from '../../src/api/types.ts';
import type { ObjectPair } from '../../src/controller/state-diff.ts';
import { LAST_APPLIED_ANNOTATION } from '../../src/diff/index.ts';
import { type JsonObject, stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import type { Random } from './conformance.ts';
import { randomJq, randomPointer } from './ignore-generator.ts';
import { mutate, randomObject } from './kube-generator.ts';

export const LABEL_KEY = 'app.kubernetes.io/instance';

/** Adds tracking data that is right, wrong, missing or not valid. */
function track(random: Random, object: JsonObject, kind: string): void {
  const metadata = object.metadata as JsonObject;
  if (random.chance(0.6))
    metadata.labels = { ...labelsOf(metadata.labels), [LABEL_KEY]: random.pick(['web', 'other']) };
  if (random.chance(0.5)) {
    const id = `${random.pick(['web', 'web', 'other'])}:apps/${kind}:x/test`;
    metadata.annotations = { ...labelsOf(metadata.annotations), 'argocd.argoproj.io/tracking-id': id };
  }
  if (random.chance(0.03)) metadata.annotations = random.pick([{ a: 1 }, 'x', null]);
}
const labelsOf = (value: unknown): JsonObject =>
  typeof value === 'object' && value !== null ? { ...value } : {};

/** Adds the rules for the pair to `ignores`. */
export function randomPair(random: Random, ignores: ResourceIgnoreDifferences[]): ObjectPair {
  const [apiVersion, kind] = random.pick([
    ['apps/v1', 'Deployment'],
    ['v1', 'Service'],
    ['v1', 'ConfigMap'],
    ['policy/v1', 'PodDisruptionBudget'],
    ['example.com/v1', 'Widget'],
    ['apiextensions.k8s.io/v1', 'CustomResourceDefinition'],
    ['rbac.authorization.k8s.io/v1', 'ClusterRole'],
  ] as const);
  const create = (): JsonObject => ({
    ...(kind === 'Widget' || kind === 'CustomResourceDefinition'
      ? randomObject(random, 'apps/v1', 'Deployment')
      : randomObject(random, apiVersion, kind)),
    apiVersion,
    kind,
  });
  const target = create();
  const live = mutate(random, target, create());
  Object.assign(live, { apiVersion, kind, metadata: { ...labelsOf(live.metadata), name: 'test' } });
  if (random.chance(0.4)) {
    const annotations = labelsOf((live.metadata as JsonObject).annotations);
    annotations[LAST_APPLIED_ANNOTATION] = stringifyJson(mutate(random, target, live));
    (live.metadata as JsonObject).annotations = annotations;
  }
  track(random, target, kind);
  track(random, live, kind);
  if (random.chance(0.15)) {
    const annotations = labelsOf((target.metadata as JsonObject).annotations);
    annotations['argocd.argoproj.io/ignore-differences'] =
      `jsonPointers: [${JSON.stringify(randomPointer(random, live))}]`;
    (target.metadata as JsonObject).annotations = annotations;
  }
  if (random.chance(0.4)) {
    ignores.push({
      group: apiVersion.includes('/') ? apiVersion.split('/')[0]! : '',
      kind,
      jsonPointers: [randomPointer(random, live)],
      ...(random.chance(0.4) ? { jqPathExpressions: [randomJq(random, live)] } : {}),
    });
  }
  const side = random.next();
  return {
    ...(side > 0.1 ? { target: target as unknown as KubernetesObject } : {}),
    ...(side < 0.1 || side > 0.2 ? { live: live as unknown as KubernetesObject } : {}),
  };
}
