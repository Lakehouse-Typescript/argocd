/**
 * A cluster that follows simple rules, written in annotations, so that the sync engine and the original's can run the
 * same scenario. The Go twin of this file belongs to the oracle (see test/fixtures/README.md).
 *
 * All annotations start with `test.example.com/`:
 * - `health`: comma-separated health at each age, `error` for a failing check; none for kinds without health
 * - `apply`: `fail` for writes that fail, `invalid` for objects that fail the dry run too, `gone` and `long` for errors
 *   of the API server about unknown kinds and long annotations
 * - `update`, `delete`, `migrate`: `fail` for operations that fail
 * - `touch`: `true` for objects that somebody changes all the time
 * - `vanish`: age at which the object disappears
 * Objects with the finalizer `example.com/hold` need one step to be deleted, names with `hidden` cannot be read.
 */
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import { ArgoError } from '../../src/errors.ts';
import type { HealthStatus } from '../../src/health/index.ts';
import { cloneJson, compareStrings } from '../../src/json/index.ts';
import {
  annotationOf,
  type GroupVersionKind,
  gvkOf,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  resourceKeyOf,
} from '../../src/kube/types.ts';
import { kindDefined } from '../../src/sync/task.ts';
import type { ApiResource, ApplyOptions, DryRun, SyncCluster } from '../../src/sync/types.ts';

const CLUSTER_WIDE = ['Namespace', 'ClusterRole', 'CustomResourceDefinition'];
const KINDS = ['ConfigMap', 'Service', 'Deployment', 'Job', 'Pod', ...CLUSTER_WIDE];
const API_ERRORS: Record<string, string> = {
  gone: 'the server could not find the requested resource',
  long: 'metadata.annotations: Too long: must have at most 262144 bytes',
};
const VERBS = ['get', 'update', 'delete', 'patch', 'create'];

const rule = (object: unknown, name: string): string =>
  annotationOf(object, `test.example.com/${name}`) ?? '';
const notFound = (key: string): ArgoError => new ArgoError('NOT_FOUND', `${key} not found`);
const failure = (message: string): ArgoError => new ArgoError('KUBERNETES_API', message);

export class SimulatedCluster implements SyncCluster {
  readonly objects = new Map<string, KubernetesObject>();
  readonly #customKinds = new Set<string>();
  /** Every write since the log was last cleared. */
  log: string[] = [];

  constructor(live: readonly KubernetesObject[]) {
    for (const object of live) {
      this.objects.set(this.#key(object), cloneJson(object));
      const defined = kindDefined(object);
      if (defined !== undefined) this.#customKinds.add(defined);
    }
  }

  /** Deletes one of the objects behind the controller's back. */
  lose(index: number): void {
    const keys = [...this.objects.keys()].sort(compareStrings);
    if (keys.length > 0) this.objects.delete(keys[index % keys.length]!);
  }

  isNamespaced = (group: string, kind: string): boolean | undefined =>
    group === 'test.io' && !this.#customKinds.has(`${group}/${kind}`)
      ? undefined
      : !CLUSTER_WIDE.includes(kind);

  health = (object: unknown): HealthStatus | undefined => {
    const states = rule(object, 'health').split(',');
    const status = states[Math.min(Number(rule(object, 'age')), states.length - 1)];
    if (status === undefined || status === '') return undefined;
    if (status === 'error') throw new Error('check failed');
    return { status: status as HealthStatus['status'], message: `${nameOf(object)} is ${status}` };
  };

  async apiResource(gvk: GroupVersionKind): Promise<ApiResource> {
    const { group, version, kind } = gvk;
    const custom = [...this.#customKinds].some((known) => known.startsWith(`${group}/`));
    if (group === 'test.io' && !custom) {
      const text = `${group}/${version}`;
      throw notFound(`failed to discover server resources for group version ${text}: group ${text}`);
    }
    if (!this.#customKinds.has(`${group}/${kind}`) && (group === 'test.io' || !KINDS.includes(kind))) {
      throw notFound(`${kind}.${group} ""`);
    }
    return {
      group,
      version,
      kind,
      name: kind.toLowerCase(),
      namespaced: !CLUSTER_WIDE.includes(kind),
      verbs: VERBS,
    };
  }

  async get(gvk: GroupVersionKind, name: string, namespace: string): Promise<KubernetesObject> {
    await this.apiResource(gvk);
    const key = this.#keyOf(gvk, name, namespace);
    if (name.startsWith('hidden')) throw failure(`no access to ${key}`);
    const object = this.objects.get(key);
    if (object === undefined) throw notFound(key);
    return cloneJson(object);
  }

  async update(object: KubernetesObject, options?: { dryRun?: DryRun }): Promise<KubernetesObject> {
    if (options?.dryRun !== undefined) {
      this.#write('put', object, options.dryRun, `rv=${object.metadata?.resourceVersion ?? ''}`);
      return object;
    }
    const key = this.#key(object);
    const { resourceVersion, finalizers = [], deletionTimestamp } = object.metadata ?? {};
    this.log.push(`update ${key} rv=${resourceVersion} finalizers=${finalizers.join(',')}`);
    const current = this.objects.get(key);
    if (current === undefined) throw notFound(key);
    if (rule(current, 'update') === 'fail') throw failure(`update of ${key} failed`);
    if (current.metadata?.resourceVersion !== resourceVersion) {
      throw new ArgoError('CONFLICT', `${key} was modified`);
    }
    const next = withVersionAfter(object, current);
    if (deletionTimestamp !== undefined && finalizers.length === 0) this.objects.delete(key);
    else this.objects.set(key, next);
    return next;
  }

  async delete(
    gvk: GroupVersionKind,
    name: string,
    namespace: string,
    options: { propagationPolicy: string },
  ): Promise<void> {
    const key = this.#keyOf(gvk, name, namespace);
    this.log.push(`delete ${key} ${options.propagationPolicy}`);
    const object = this.objects.get(key);
    if (object === undefined) throw notFound(key);
    if (rule(object, 'delete') === 'fail') throw failure(`deletion of ${key} failed`);
    if ((object.metadata?.finalizers ?? []).length === 0) {
      this.objects.delete(key);
      return;
    }
    const next = withVersionAfter(object, object);
    next.metadata = { ...next.metadata, deletionTimestamp: '2023-11-14T22:13:20Z' };
    this.objects.set(key, next);
  }

  async apply(object: KubernetesObject, options: ApplyOptions): Promise<string> {
    const { force, validate, serverSide } = options;
    return this.#write(
      'apply',
      object,
      options.dryRun,
      `force=${force} validate=${validate} ssa=${serverSide}`,
    );
  }

  async create(object: KubernetesObject, options: { dryRun: DryRun; validate: boolean }): Promise<string> {
    return this.#write('create', object, options.dryRun, `validate=${options.validate}`);
  }

  async createObject(object: KubernetesObject): Promise<KubernetesObject> {
    const key = this.#key(object);
    this.log.push(`post ${key}`);
    if (rule(object, 'apply') === 'fail') throw failure(`creation of ${key} failed`);
    if (this.objects.has(key)) throw new KubernetesApiError(`${key} already exists`, 409, 'AlreadyExists');
    const created = withVersionAfter(object, undefined);
    created.metadata = { ...created.metadata, uid: key };
    if (CLUSTER_WIDE.includes(gvkOf(object).kind)) delete created.metadata.namespace;
    this.objects.set(key, created);
    return cloneJson(created);
  }

  async replace(object: KubernetesObject, options: { dryRun: DryRun; force: boolean }): Promise<string> {
    return this.#write('replace', object, options.dryRun, `force=${options.force}`);
  }

  async migrateFieldManager(object: KubernetesObject, from: string): Promise<void> {
    // The original's client reads the object first.
    const current = await this.get(gvkOf(object), nameOf(object), namespaceOf(object)).catch(
      (error: Error) => {
        throw failure(`failed to get fresh object for CSA migration: ${error.message}`);
      },
    );
    const { managedFields = [] } = current.metadata ?? {};
    if (!managedFields.some(({ operation, manager }) => operation === 'Update' && manager === from)) return;
    const key = this.#key(object);
    this.log.push(`migrate ${key}`);
    if (rule(current, 'migrate') === 'fail') throw failure(`migration of ${key} failed`);
  }

  /** Lets time pass: ages all objects, which changes their health, and ends slow deletions. */
  advance(): void {
    for (const [key, object] of this.objects) {
      const age = Number(rule(object, 'age')) + 1;
      const metadata = {
        ...object.metadata,
        annotations: { ...object.metadata?.annotations, 'test.example.com/age': String(age) },
      };
      if (metadata.deletionTimestamp !== undefined) {
        metadata.finalizers = (metadata.finalizers ?? []).filter(
          (finalizer) => finalizer !== 'example.com/hold',
        );
      }
      const isDeleted = metadata.deletionTimestamp !== undefined && metadata.finalizers?.length === 0;
      if (rule(object, 'vanish') === String(age) || isDeleted) {
        this.objects.delete(key);
        continue;
      }
      const next = { ...object, metadata };
      this.objects.set(key, rule(object, 'touch') === 'true' ? withVersionAfter(next, next) : next);
    }
  }

  #write(verb: string, object: KubernetesObject, dryRun: DryRun, flags: string): string {
    const key = this.#key(object);
    this.log.push(`${verb} ${key} dry=${dryRun === 'client'} ${flags}`);
    const outcome = rule(object, 'apply');
    if (outcome === 'invalid' || (outcome === 'fail' && dryRun === 'none'))
      throw failure(`${verb} of ${key} failed`);
    if (dryRun !== 'none') return `${key} dry run`;
    if (API_ERRORS[outcome]) throw failure(API_ERRORS[outcome]);
    const { group, kind } = gvkOf(object);
    if (this.isNamespaced(group, kind) === undefined) throw failure(`no matches for kind ${kind}`);

    const current = this.objects.get(key);
    const next = withVersionAfter(object, current);
    const metadata = { ...next.metadata, uid: current?.metadata?.uid ?? key };
    if (CLUSTER_WIDE.includes(gvkOf(object).kind)) delete metadata.namespace;
    const { finalizers, deletionTimestamp } = current?.metadata ?? {};
    if (finalizers !== undefined && finalizers.length > 0) metadata.finalizers = finalizers;
    if (deletionTimestamp !== undefined) metadata.deletionTimestamp = deletionTimestamp;
    this.objects.set(key, { ...next, metadata });
    const defined = kindDefined(object);
    if (defined !== undefined) this.#customKinds.add(defined);
    return `${key} ${current === undefined ? 'created' : 'configured'}`;
  }

  #key(object: KubernetesObject): string {
    return this.#keyOf(gvkOf(object), nameOf(object), namespaceOf(object));
  }

  #keyOf({ group, kind }: GroupVersionKind, name: string, namespace: string): string {
    return keyText({ group, kind, name, namespace: CLUSTER_WIDE.includes(kind) ? '' : namespace });
  }

  /** The live objects by their own key, as the cluster cache reports them. */
  get live(): Map<string, KubernetesObject> {
    return new Map(
      [...this.objects.values()].map((object) => [keyText(resourceKeyOf(object)), cloneJson(object)]),
    );
  }
}

function withVersionAfter(object: KubernetesObject, current: KubernetesObject | undefined): KubernetesObject {
  const version = Number(current?.metadata?.resourceVersion ?? 0) + 1;
  return { ...object, metadata: { ...object.metadata, resourceVersion: String(version) } };
}
