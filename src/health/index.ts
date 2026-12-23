/** Health of Kubernetes resources: the built-in checks and how they combine with custom ones. */
import type { HealthStatusCode } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import {
  getArray,
  getNumber,
  getObject,
  getPath,
  getString,
  type JsonObject,
  parseJson,
} from '../json/index.ts';
import { annotationOf, gvkOf, nameOf, namespaceOf } from '../kube/types.ts';
import { HOOK_FINALIZER, IGNORE_RESTART_POLICY_ANNOTATION, isHook } from '../sync/annotations.ts';

/** Health of a resource with an explanation. */
export interface HealthStatus {
  /** Empty when a custom check returned nothing usable, as in the original. */
  status: HealthStatusCode | '';
  /** Empty when there is nothing to explain. */
  message: string;
  /** Set by custom checks that want to say themselves what a resource under deletion waits for. */
  deletionMessage?: string;
}

/**
 * Checks the health of an object in place of the built-in checks. Returns `undefined` when it has nothing to say
 * about this kind of object, and throws when the check itself fails.
 */
export type HealthOverride = (object: JsonObject) => HealthStatus | undefined;

const ORDER: HealthStatusCode[] = ['Healthy', 'Suspended', 'Progressing', 'Missing', 'Degraded', 'Unknown'];

/** True when `next` is worse than `current`. An unknown text counts as healthy, as in the original. */
export const isWorseHealth = (current: string, next: string): boolean =>
  healthRank(next) > healthRank(current);

const healthRank = (status: string): number => Math.max(0, ORDER.indexOf(status as HealthStatusCode));

const status = (code: HealthStatusCode, message = ''): HealthStatus => ({ status: code, message });

/**
 * The health of a live object, or `undefined` for kinds that have no notion of health, such as a ConfigMap.
 * Throws an `ArgoError` when a check fails; the health is unknown then.
 */
export function resourceHealth(object: JsonObject, override?: HealthOverride): HealthStatus | undefined {
  const health = customHealth(object, override) ?? builtInHealth(object);
  return pendingDeletionHealth(object, health) ?? health;
}

/** Like {@link resourceHealth}, but reports a failed check as `Unknown` with the error as message. */
export function resourceHealthOrUnknown(
  object: JsonObject,
  override?: HealthOverride,
): HealthStatus | undefined {
  try {
    return resourceHealth(object, override);
  } catch (error) {
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    return status('Unknown', errorMessage(cause));
  }
}

function customHealth(object: JsonObject, override: HealthOverride | undefined): HealthStatus | undefined {
  try {
    return override?.(object);
  } catch (error) {
    const name = `${namespaceOf(object)}/${nameOf(object)}`;
    throw new ArgoError('LUA_FAILED', `failed to get resource health for ${name}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** A resource under deletion is in progress, unless only the hook finalizer holds it: then its own health counts. */
function pendingDeletionHealth(
  object: JsonObject,
  health: HealthStatus | undefined,
): HealthStatus | undefined {
  const finalizers = getArray(object, 'metadata', 'finalizers');
  if (getString(object, 'metadata', 'deletionTimestamp') === '' || finalizers.includes(HOOK_FINALIZER)) {
    return undefined;
  }
  if (health?.deletionMessage) return { status: health.status, message: health.deletionMessage };
  const blockers = finalizers.length > 0 ? `; blocked by finalizers: ${finalizers.join(', ')}` : '';
  return status('Progressing', `Pending deletion${blockers}`);
}

type Check = (object: JsonObject) => HealthStatus;

/** Checks by `group/kind`, with the versions they understand; any version where none is given. */
const CHECKS = new Map<string, { check: Check; versions?: string[]; name?: string }>([
  ['apps/Deployment', { check: deploymentHealth, versions: ['v1'] }],
  ['apps/StatefulSet', { check: statefulSetHealth, versions: ['v1'] }],
  ['apps/ReplicaSet', { check: replicaSetHealth, versions: ['v1'] }],
  ['apps/DaemonSet', { check: daemonSetHealth, versions: ['v1'] }],
  ['extensions/Ingress', { check: ingressHealth }],
  ['networking.k8s.io/Ingress', { check: ingressHealth }],
  ['argoproj.io/Workflow', { check: workflowHealth }],
  ['apiregistration.k8s.io/APIService', { check: apiServiceHealth, versions: ['v1', 'v1beta1'] }],
  ['/Service', { check: serviceHealth, versions: ['v1'] }],
  ['/PersistentVolumeClaim', { check: volumeClaimHealth, versions: ['v1'] }],
  ['/Pod', { check: podHealth, versions: ['v1'] }],
  ['batch/Job', { check: jobHealth, versions: ['v1'] }],
  ['autoscaling/HorizontalPodAutoscaler', { check: autoscalerHealth, versions: ['v1', 'v2'], name: 'HPA' }],
]);

function builtInHealth(object: JsonObject): HealthStatus | undefined {
  const { group, version, kind } = gvkOf(object);
  const entry = CHECKS.get(`${group}/${kind}`);
  if (entry === undefined) return undefined;
  if (entry.versions?.includes(version) === false) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `unsupported ${entry.name ?? kind} GVK: ${group}/${version}, Kind=${kind}`,
    );
  }
  return entry.check(object);
}

/** True when the kind has a built-in health check. */
export const hasBuiltInHealth = (group: string, kind: string): boolean => CHECKS.has(`${group}/${kind}`);

const statusNumber = (object: JsonObject, field: string): number => getNumber(object, 'status', field) ?? 0;
const generationOf = (object: JsonObject): number => getNumber(object, 'metadata', 'generation') ?? 0;
const quote = (text: string): string => JSON.stringify(text);

function conditionOf(object: JsonObject, type: string): unknown {
  return getArray(object, 'status', 'conditions').find((condition) => getString(condition, 'type') === type);
}

function deploymentHealth(deployment: JsonObject): HealthStatus {
  if (getPath(deployment, 'spec', 'paused') === true) return status('Suspended', 'Deployment is paused');
  if (generationOf(deployment) > statusNumber(deployment, 'observedGeneration')) {
    return status(
      'Progressing',
      'Waiting for rollout to finish: observed deployment generation less than desired generation',
    );
  }
  if (getString(conditionOf(deployment, 'Progressing'), 'reason') === 'ProgressDeadlineExceeded') {
    return status('Degraded', `Deployment ${quote(nameOf(deployment))} exceeded its progress deadline`);
  }
  const wanted = getNumber(deployment, 'spec', 'replicas');
  const updated = statusNumber(deployment, 'updatedReplicas');
  const replicas = statusNumber(deployment, 'replicas');
  const available = statusNumber(deployment, 'availableReplicas');
  const wait = (text: string): HealthStatus =>
    status('Progressing', `Waiting for rollout to finish: ${text}...`);
  if (wanted !== undefined && updated < wanted) {
    return wait(`${updated} out of ${wanted} new replicas have been updated`);
  }
  if (replicas > updated) return wait(`${replicas - updated} old replicas are pending termination`);
  if (available < updated) return wait(`${available} of ${updated} updated replicas are available`);
  return status('Healthy');
}

function statefulSetHealth(set: JsonObject): HealthStatus {
  const observed = statusNumber(set, 'observedGeneration');
  if (observed === 0 || generationOf(set) > observed) {
    return status('Progressing', 'Waiting for statefulset spec update to be observed...');
  }
  const wanted = getNumber(set, 'spec', 'replicas');
  const ready = statusNumber(set, 'readyReplicas');
  const updated = statusNumber(set, 'updatedReplicas');
  if (wanted !== undefined && ready < wanted) {
    return status('Progressing', `Waiting for ${wanted - ready} pods to be ready...`);
  }
  const strategy = getString(set, 'spec', 'updateStrategy', 'type');
  if (
    strategy === 'RollingUpdate' &&
    getObject(set, 'spec', 'updateStrategy', 'rollingUpdate') !== undefined
  ) {
    const partition = getNumber(set, 'spec', 'updateStrategy', 'rollingUpdate', 'partition');
    if (wanted !== undefined && partition !== undefined && updated < wanted - partition) {
      return status(
        'Progressing',
        `Waiting for partitioned roll out to finish: ${updated} out of ${wanted - partition} new pods have been updated...`,
      );
    }
    return status('Healthy', `partitioned roll out complete: ${updated} new pods have been updated...`);
  }
  if (strategy === 'OnDelete') return status('Healthy', `statefulset has ${ready} ready pods`);
  const updateRevision = getString(set, 'status', 'updateRevision');
  const currentRevision = getString(set, 'status', 'currentRevision');
  if (updateRevision !== currentRevision) {
    return status(
      'Progressing',
      `waiting for statefulset rolling update to complete ${updated} pods at revision ${updateRevision}...`,
    );
  }
  const current = statusNumber(set, 'currentReplicas');
  return status(
    'Healthy',
    `statefulset rolling update complete ${current} pods at revision ${currentRevision}...`,
  );
}

function replicaSetHealth(set: JsonObject): HealthStatus {
  if (generationOf(set) > statusNumber(set, 'observedGeneration')) {
    return status(
      'Progressing',
      'Waiting for rollout to finish: observed replica set generation less than desired generation',
    );
  }
  const failure = conditionOf(set, 'ReplicaFailure');
  if (getString(failure, 'status') === 'True') return status('Degraded', getString(failure, 'message'));
  const wanted = getNumber(set, 'spec', 'replicas');
  const available = statusNumber(set, 'availableReplicas');
  if (wanted !== undefined && available < wanted) {
    return status(
      'Progressing',
      `Waiting for rollout to finish: ${available} out of ${wanted} new replicas are available...`,
    );
  }
  return status('Healthy');
}

function daemonSetHealth(set: JsonObject): HealthStatus {
  if (generationOf(set) > statusNumber(set, 'observedGeneration')) {
    return status(
      'Progressing',
      'Waiting for rollout to finish: observed daemon set generation less than desired generation',
    );
  }
  const updated = statusNumber(set, 'updatedNumberScheduled');
  const wanted = statusNumber(set, 'desiredNumberScheduled');
  if (getString(set, 'spec', 'updateStrategy', 'type') === 'OnDelete') {
    return status('Healthy', `daemon set ${updated} out of ${wanted} new pods have been updated`);
  }
  const rollout = `Waiting for daemon set ${quote(nameOf(set))} rollout to finish`;
  if (updated < wanted) {
    return status('Progressing', `${rollout}: ${updated} out of ${wanted} new pods have been updated...`);
  }
  const available = statusNumber(set, 'numberAvailable');
  if (available < wanted) {
    return status('Progressing', `${rollout}: ${available} of ${wanted} updated pods are available...`);
  }
  return status('Healthy');
}

const hasLoadBalancer = (object: JsonObject): boolean =>
  getArray(object, 'status', 'loadBalancer', 'ingress').length > 0;

function ingressHealth(ingress: JsonObject): HealthStatus {
  return status(hasLoadBalancer(ingress) ? 'Healthy' : 'Progressing');
}

function serviceHealth(service: JsonObject): HealthStatus {
  const waits = getString(service, 'spec', 'type') === 'LoadBalancer' && !hasLoadBalancer(service);
  return status(waits ? 'Progressing' : 'Healthy');
}

function volumeClaimHealth(claim: JsonObject): HealthStatus {
  switch (getString(claim, 'status', 'phase')) {
    case 'Lost':
      return status('Degraded');
    case 'Pending':
      return status('Progressing');
    case 'Bound':
      return status('Healthy');
    default:
      return status('Unknown');
  }
}

function workflowHealth(workflow: JsonObject): HealthStatus {
  const message = getString(workflow, 'status', 'message');
  switch (getString(workflow, 'status', 'phase')) {
    case '':
    case 'Pending':
    case 'Running':
      return status('Progressing', message);
    case 'Succeeded':
      return status('Healthy', message);
    case 'Failed':
    case 'Error':
      return status('Degraded', message);
    default:
      return status('Unknown', message);
  }
}

function apiServiceHealth(service: JsonObject): HealthStatus {
  const available = conditionOf(service, 'Available');
  if (available === undefined) return status('Progressing', 'Waiting to be processed');
  return status(
    getString(available, 'status') === 'True' ? 'Healthy' : 'Progressing',
    `${getString(available, 'reason')}: ${getString(available, 'message')}`,
  );
}

function jobHealth(job: JsonObject): HealthStatus {
  let result = status('Progressing');
  for (const condition of getArray(job, 'status', 'conditions')) {
    const message = getString(condition, 'message');
    const type = getString(condition, 'type');
    // A failure is final. A resumed job keeps the condition `Suspended` with status False while it runs.
    if (type === 'Failed') return status('Degraded', lastFailure(job));
    if (type === 'Complete')
      result = status(result.status === 'Suspended' ? 'Suspended' : 'Healthy', message);
    if (type === 'Suspended' && getString(condition, 'status') === 'True')
      result = status('Suspended', message);
  }
  return result;
}

const lastFailure = (job: JsonObject): string =>
  getString(
    getArray(job, 'status', 'conditions').findLast((condition) => getString(condition, 'type') === 'Failed'),
    'message',
  );

/** How long an autoscaler may fail to read metrics, for example during a rollout, before it counts as degraded. */
const METRIC_FAILURE_GRACE_PERIOD_MS = 2 * 60 * 1000;
const DEGRADED_AUTOSCALER = new Set([
  'AbleToScale/FailedGetScale',
  'AbleToScale/FailedUpdateScale',
  'ScalingActive/FailedComputeMetricsReplicas',
  'ScalingActive/InvalidSelector',
]);
const METRIC_FAILURES = new Set([
  'ScalingActive/FailedGetResourceMetric',
  'ScalingActive/FailedGetObjectMetric',
  'ScalingActive/FailedGetPodsMetric',
  'ScalingActive/FailedGetExternalMetric',
]);

function autoscalerHealth(autoscaler: JsonObject): HealthStatus {
  const conditions = autoscalerConditions(autoscaler);
  const reasonOf = (condition: unknown): string =>
    `${getString(condition, 'type')}/${getString(condition, 'reason')}`;

  const degraded = conditions.find((condition) => DEGRADED_AUTOSCALER.has(reasonOf(condition)));
  if (degraded !== undefined) return status('Degraded', getString(degraded, 'message'));

  const failure = conditions.find((condition) => METRIC_FAILURES.has(reasonOf(condition)));
  if (failure !== undefined) {
    const since = Date.now() - Date.parse(getString(failure, 'lastTransitionTime'));
    return status(
      since < METRIC_FAILURE_GRACE_PERIOD_MS ? 'Progressing' : 'Degraded',
      getString(failure, 'message'),
    );
  }
  const healthy = conditions.find(
    (condition) =>
      ['AbleToScale', 'ScalingLimited'].includes(getString(condition, 'type')) &&
      getString(condition, 'status') === 'True',
  );
  return healthy === undefined
    ? status('Progressing', 'Waiting to Autoscale')
    : status('Healthy', getString(healthy, 'message'));
}

/** Version 1 of the API has no conditions; the cluster puts them into an annotation. */
function autoscalerConditions(autoscaler: JsonObject): unknown[] {
  if (gvkOf(autoscaler).version !== 'v1') return getArray(autoscaler, 'status', 'conditions');
  const annotation = annotationOf(autoscaler, 'autoscaling.alpha.kubernetes.io/conditions');
  if (annotation === undefined) return [];
  try {
    const conditions = parseJson(annotation);
    return Array.isArray(conditions) ? conditions : [];
  } catch (error) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `failed to convert conditions annotation to typed: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function podHealth(pod: JsonObject): HealthStatus {
  const restartPolicy = getString(pod, 'spec', 'restartPolicy');
  // A hook that waits for its image may still succeed, so waiting only counts as a failure for pods meant to stay.
  const isLongRunning =
    restartPolicy === 'Always' ||
    (annotationOf(pod, IGNORE_RESTART_POLICY_ANNOTATION) === 'true' && !isHook(pod));
  const containers = getArray(pod, 'status', 'containerStatuses');
  const message = getString(pod, 'status', 'message');

  if (isLongRunning) {
    const stuck = containers
      .map((container) => getObject(container, 'state', 'waiting'))
      .filter(isWaitingOnError);
    if (stuck.length > 0) {
      return status('Degraded', stuck.map((waiting) => getString(waiting, 'message')).join(', '));
    }
  }
  switch (getString(pod, 'status', 'phase')) {
    case 'Pending':
      return status('Progressing', message);
    case 'Succeeded':
      return status('Healthy', message);
    case 'Failed': {
      const all = [...getArray(pod, 'status', 'initContainerStatuses'), ...containers];
      return status('Degraded', message || (all.map(containerFailure).find((text) => text !== '') ?? ''));
    }
    case 'Running':
      if (isLongRunning) return runningPodHealth(pod, containers, message);
      if (restartPolicy === 'OnFailure' || restartPolicy === 'Never') return status('Progressing', message);
  }
  return status('Unknown', message);
}

function isWaitingOnError(waiting: JsonObject | undefined): boolean {
  const reason = getString(waiting, 'reason');
  return reason.startsWith('Err') || reason.endsWith('Error') || reason.endsWith('BackOff');
}

function containerFailure(container: unknown): string {
  const terminated = getObject(container, 'state', 'terminated');
  if (terminated === undefined) return '';
  const message = getString(terminated, 'message');
  if (message !== '') return message;
  if (getString(terminated, 'reason') === 'OOMKilled') return 'OOMKilled';
  const exitCode = getNumber(terminated, 'exitCode') ?? 0;
  if (exitCode === 0) return '';
  return `container ${quote(getString(container, 'name'))} failed with exit code ${exitCode}`;
}

function runningPodHealth(pod: JsonObject, containers: unknown[], message: string): HealthStatus {
  if (getString(conditionOf(pod, 'Ready'), 'status') === 'True') return status('Healthy', message);
  const restarted = containers.some(
    (container) => getObject(container, 'lastState', 'terminated') !== undefined,
  );
  return status(restarted ? 'Degraded' : 'Progressing', message);
}
