/** The steps of a sync and the order in which they run. */
import type { OperationPhase, ResultCode, SyncPhase } from '../api/types.ts';
import { compareStrings, getString } from '../json/index.ts';
import {
  type GroupVersionKind,
  gvkOf,
  isCrd,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  resourceKeyOf,
} from '../kube/types.ts';
import { type HookDeletePolicy, hookDeletePolicies, isHook, syncWave } from './annotations.ts';
import type { ReconciledResource } from './reconcile.ts';

/** Applies one object in one phase, or deletes it when there is only a live object. */
export class SyncTask {
  phase: SyncPhase;
  target: KubernetesObject | undefined;
  live: KubernetesObject | undefined;
  /** Set when the cluster does not know the kind yet, so that it cannot check the object. */
  skipDryRun = false;
  status: ResultCode | '' = '';
  state: OperationPhase | '' = '';
  message = '';
  waveOverride: number | undefined;

  constructor(phase: SyncPhase, { target, live }: ReconciledResource) {
    this.phase = phase;
    this.target = target;
    this.live = live;
  }

  /** The target, or the live object of a task that prunes. */
  get object(): KubernetesObject {
    return this.target ?? this.live ?? {};
  }

  get gvk(): GroupVersionKind {
    return gvkOf(this.object);
  }

  get name(): string {
    return nameOf(this.object);
  }

  get namespace(): string {
    return namespaceOf(this.object);
  }

  get wave(): number {
    return this.waveOverride ?? syncWave(this.object);
  }

  get isHook(): boolean {
    return isHook(this.object);
  }

  get isPrune(): boolean {
    return this.target === undefined;
  }

  get isPending(): boolean {
    return this.state === '';
  }

  get isRunning(): boolean {
    return this.state === 'Running';
  }

  get isCompleted(): boolean {
    return isCompleted(this.state);
  }

  /** Identifies the result of this task among those of a sync. */
  get resultKey(): string {
    return `${keyText(resourceKeyOf(this.object))}:${this.phase}`;
  }

  /** The key of the resource in the cluster. Targets of cluster-wide kinds carry a namespace, live objects do not. */
  get liveKey(): string {
    const key = resourceKeyOf(this.object);
    return keyText(this.live === undefined ? key : { ...key, namespace: namespaceOf(this.live) });
  }

  /** `group/kind/name`, as shown in messages. */
  get title(): string {
    const { group, kind } = this.gvk;
    return `${group}/${kind}/${this.name}`;
  }

  /** True for a hook with a live object that the given policy deletes. */
  isDeletedOn(policy: HookDeletePolicy): boolean {
    return this.live !== undefined && this.isHook && hookDeletePolicies(this.object).includes(policy);
  }

  /** True when an old run of the hook has to go first. */
  get isDeletedFirst(): boolean {
    return this.isPending && this.isDeletedOn('BeforeHookCreation');
  }

  toString(): string {
    const { group, kind } = this.gvk;
    const what = `${this.isHook ? 'hook' : 'resource'} ${group}/${kind}:${this.namespace}/${this.name}`;
    const change = `${this.live ? 'obj' : 'nil'}->${this.target ? 'obj' : 'nil'}`;
    return `${this.phase}/${this.wave} ${what} ${change} (${this.status},${this.state},${this.message})`;
  }
}

/** True when an operation has ended, well or badly. */
export const isCompleted = (phase: OperationPhase | ''): boolean =>
  phase === 'Succeeded' || phase === 'Failed' || phase === 'Error';

const PHASES: SyncPhase[] = ['PreSync', 'Sync', 'PostSync', 'SyncFail'];

/** Order in which kinds are applied within a wave. All other kinds come last. */
const KINDS = [
  'Namespace',
  'NetworkPolicy',
  'ResourceQuota',
  'LimitRange',
  'PodSecurityPolicy',
  'PodDisruptionBudget',
  'ServiceAccount',
  'Secret',
  'SecretList',
  'ConfigMap',
  'StorageClass',
  'PersistentVolume',
  'PersistentVolumeClaim',
  'CustomResourceDefinition',
  'ClusterRole',
  'ClusterRoleList',
  'ClusterRoleBinding',
  'ClusterRoleBindingList',
  'Role',
  'RoleList',
  'RoleBinding',
  'RoleBindingList',
  'Service',
  'DaemonSet',
  'Pod',
  'ReplicationController',
  'ReplicaSet',
  'Deployment',
  'HorizontalPodAutoscaler',
  'StatefulSet',
  'Job',
  'CronJob',
  'IngressClass',
  'Ingress',
  'APIService',
];
const KIND_ORDER = new Map(KINDS.map((kind, index) => [kind, index]));

/** Tasks in the order in which they run: by phase, wave, kind and name, with namespaces and CRDs before their users. */
export function sortTasks(tasks: readonly SyncTask[]): SyncTask[] {
  const sorted = tasks
    .map((task) => ({
      task,
      phase: PHASES.indexOf(task.phase),
      wave: task.wave,
      kind: KIND_ORDER.get(task.gvk.kind) ?? KINDS.length,
      name: task.name,
    }))
    .sort((a, b) => a.phase - b.phase || a.wave - b.wave || a.kind - b.kind || compareStrings(a.name, b.name))
    .map(({ task }) => task);
  const byNamespace = moveBeforeUsers(sorted, namespaceDefined, (object) => namespaceOf(object) || undefined);
  return moveBeforeUsers(byNamespace, kindDefined, (object) => {
    const { group, kind } = gvkOf(object);
    return `${group}/${kind}`;
  });
}

function namespaceDefined(object: KubernetesObject): string | undefined {
  const { group, kind } = gvkOf(object);
  return group === '' && kind === 'Namespace' ? nameOf(object) : undefined;
}

/** The `group/kind` that a custom resource definition adds. */
export function kindDefined(object: KubernetesObject): string | undefined {
  if (!isCrd(object)) return undefined;
  const group = getString(object, 'spec', 'group');
  const kind = getString(object, 'spec', 'names', 'kind');
  return group === '' || kind === '' ? undefined : `${group}/${kind}`;
}

/** Moves each task that defines something before the first task that uses it, into the phase and wave of that task. */
function moveBeforeUsers(
  tasks: readonly SyncTask[],
  definition: (object: KubernetesObject) => string | undefined,
  use: (object: KubernetesObject) => string | undefined,
): SyncTask[] {
  const result: SyncTask[] = [];
  const firstUsers = new Map<string, SyncTask>();
  for (const task of tasks) {
    const defined = task.target && definition(task.target);
    const user = defined === undefined ? undefined : firstUsers.get(defined);
    if (user !== undefined) {
      task.waveOverride = user.wave;
      task.phase = user.phase;
      result.splice(result.indexOf(user), 0, task);
      continue;
    }
    result.push(task);
    const used = task.target && defined === undefined ? use(task.target) : undefined;
    if (used !== undefined && !firstUsers.has(used)) firstUsers.set(used, task);
  }
  return result;
}
