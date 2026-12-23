/**
 * Writes to a cluster the way Argo CD does through kubectl: apply, server-side apply, create and replace, with the
 * messages kubectl prints. Port of gitops-engine's `pkg/utils/kube` and of the kubectl commands it calls.
 *
 * Kubectl reads manifests from files and names them in its errors. There is no file here, so these errors name
 * `"manifest"` instead.
 */
import { sleep } from '../async.ts';
import { LAST_APPLIED_ANNOTATION } from '../diff/index.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { applyMergePatch } from '../json/patch.ts';
import { applyStrategicPatch, UnknownFieldError } from '../kube/strategic-merge.ts';
import { decodeStruct, type StructSchema, structForObject } from '../kube/typed.ts';
import {
  annotationOf,
  type GroupVersionKind,
  gvkOf,
  type KubernetesObject,
  nameOf,
  namespaceOf,
  toApiVersion,
  withNamespace,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ApiResource, ApplyOptions, DryRun, PropagationPolicy, SyncCluster } from '../sync/types.ts';
import { hasReason, KubernetesApiError } from './api-error.ts';
import type { KubeClient } from './client.ts';
import { Discovery, wrap } from './discovery.ts';
import { threeWayPatch, withLastApplied, withoutNulls, withUpdatedAnnotation } from './last-applied.ts';
import { hasUpdateBy, updateManagersOf, upgradeManagedFields } from './managed-fields.ts';
import { describeReconcile, reconcileRbac } from './rbac-reconcile.ts';

const SOURCE = '"manifest"';
const MAX_PATCH_RETRIES = 5;
const RBAC = 'rbac.authorization.k8s.io/v1';

/** An object to write, with the resource it belongs to. */
interface Target {
  object: KubernetesObject;
  resource: ApiResource;
  name: string;
  /** Empty for cluster-scoped kinds. */
  namespace: string;
}

/** What kubectl prints: the line about the object, and warnings. */
interface Output {
  line: string;
  warnings: string[];
}

type Signal = AbortSignal | undefined;

/** What the original runs kubectl for. */
export type WriteCommand = 'apply' | 'auth' | 'create' | 'replace';

/** Waits until a command may run. The result is called when the command has ended. */
export type WriteGate = (command: WriteCommand, signal: AbortSignal | undefined) => Promise<() => void>;

/** Options of {@link ResourceOperations}. */
export interface ResourceOperationsOptions {
  /** Limits how many commands run at the same time. */
  gate?: WriteGate | undefined;
  /** Shares the discovery cache with other users of the same cluster. */
  discovery?: Discovery;
  logger?: Logger;
}

/** The cluster operations of a sync. */
export class ResourceOperations implements SyncCluster {
  readonly #client: KubeClient;
  /** For what the original does through kubectl. */
  readonly #kubectl: KubeClient;
  readonly #discovery: Discovery;
  readonly #gate: WriteGate | undefined;
  readonly #logger: Logger;

  constructor(client: KubeClient, options: ResourceOperationsOptions = {}) {
    this.#client = client;
    this.#kubectl = client.derive({ namesResources: true });
    this.#logger = options.logger ?? silentLogger;
    this.#gate = options.gate;
    this.#discovery = options.discovery ?? new Discovery(client, this.#logger);
  }

  /** Finds how a kind is served, see {@link Discovery.resourceFor}. */
  apiResource(gvk: GroupVersionKind, verb: string, signal?: AbortSignal): Promise<ApiResource> {
    return this.#discovery.resourceFor(gvk, verb, signal);
  }

  async #resourceFor(
    gvk: GroupVersionKind,
    verb: string,
    prefix: string,
    signal: Signal,
  ): Promise<ApiResource> {
    try {
      return await this.#discovery.resourceFor(gvk, verb, signal);
    } catch (error) {
      throw wrap(prefix, error);
    }
  }

  /** Reads an object. */
  async get(
    gvk: GroupVersionKind,
    name: string,
    namespace: string,
    signal?: AbortSignal,
  ): Promise<KubernetesObject> {
    const resource = await this.#resourceFor(gvk, 'get', 'failed to get api resource', signal);
    return this.#client.get(resource, name, { namespace: scoped(resource, namespace), signal });
  }

  /**
   * Creates an object as it is, without the checks of kubectl. Throws an API error with the reason `AlreadyExists`
   * when the name is taken.
   */
  async createObject(object: KubernetesObject, signal?: AbortSignal): Promise<KubernetesObject> {
    const resource = await this.#resourceFor(gvkOf(object), 'create', 'failed to get api resource', signal);
    return this.#client.create(resource, object, {
      namespace: scoped(resource, namespaceOf(object)),
      signal,
    });
  }

  /** Replaces a stored object. With `metadata.resourceVersion` it fails with `CONFLICT` if somebody changed it. */
  async update(
    object: KubernetesObject,
    { dryRun = 'none', signal }: { dryRun?: DryRun; signal?: AbortSignal | undefined } = {},
  ): Promise<KubernetesObject> {
    const prefix = 'error creating discovery client for config';
    const resource = await this.#resourceFor(gvkOf(object), 'update', prefix, signal);
    return this.#client.update(resource, object, {
      namespace: scoped(resource, namespaceOf(object)),
      dryRun: dryRun !== 'none',
      signal,
    });
  }

  /** Deletes an object. By default its dependents are deleted before it. */
  async delete(
    gvk: GroupVersionKind,
    name: string,
    namespace: string,
    options: { propagationPolicy?: PropagationPolicy; signal?: AbortSignal | undefined } = {},
  ): Promise<void> {
    const { propagationPolicy = 'Foreground', signal } = options;
    const resource = await this.#resourceFor(gvk, 'delete', 'failed to get api resource', signal);
    await this.#client.delete(resource, name, {
      namespace: scoped(resource, namespace),
      propagationPolicy,
      signal,
    });
  }

  /** Applies like `kubectl apply` and returns what it prints, such as `deployment.apps/web configured`. */
  async apply(object: KubernetesObject, options: ApplyOptions): Promise<string> {
    const { dryRun, serverSide, signal } = options;
    this.#logger[dryRun === 'none' ? 'info' : 'debug']('Applying resource', {
      ...this.#logFields(object),
      dryRun,
      manager: options.manager,
      serverSideApply: serverSide,
    });
    let reconciled = '';
    // An apply cannot change the role of a binding. A server-side apply reports that as an error, as does Argo CD.
    if (!serverSide && object.apiVersion === RBAC) {
      const reconcile = (): Promise<Output> => this.#reconcile(object, dryRun, signal);
      try {
        reconciled = await this.#print('auth', signal, reconcile);
      } catch (error) {
        throw wrap('error running kubectl auth reconcile', error);
      }
    }
    return this.#print('apply', signal, async () => {
      checkApplyOptions(options);
      const target = await this.#target(object, signal);
      if (target.name === '' && object.metadata?.generateName)
        throw invalid(`from ${object.metadata.generateName}: cannot use generate name with apply`);
      const output = serverSide
        ? (await this.#serverSideApply(target, options)).output
        : await this.#clientSideApply(target, options);
      return { ...output, line: reconciled + output.line };
    });
  }

  /** The object a server-side apply would produce, with managed fields. Used for server-side diffs. */
  async dryRunApply(
    object: KubernetesObject,
    manager: string,
    signal?: AbortSignal,
  ): Promise<KubernetesObject> {
    return this.#run('apply', signal, async () => {
      const target = await this.#target(object, signal);
      const { result, output } = await this.#serverSideApply(target, { dryRun: 'server', manager, signal });
      if (output.warnings.length > 0)
        this.#logger.info('Command output had warnings', { warnings: output.warnings });
      return result;
    });
  }

  /** Creates like `kubectl create` and returns what it prints. */
  create(
    object: KubernetesObject,
    { dryRun, validate, signal }: Omit<ApplyOptions, 'force' | 'serverSide' | 'manager'>,
  ): Promise<string> {
    return this.#print('create', signal, async () => {
      const target = await this.#target(object, signal, 'default');
      let created = withUpdatedAnnotation(target.object);
      if (dryRun !== 'client') {
        try {
          created = await this.#post({ ...target, object: created }, dryRun, signal, {
            fieldValidation: validate ? 'Strict' : 'Ignore',
          });
        } catch (error) {
          throw during('creating', error);
        }
      }
      return output(created, 'created', dryRun);
    });
  }

  /** Replaces like `kubectl replace` and returns what it prints. With `force` it deletes and creates. */
  replace(
    object: KubernetesObject,
    { dryRun, force, signal }: Omit<ApplyOptions, 'validate' | 'serverSide' | 'manager'>,
  ): Promise<string> {
    this.#logger.info('Replacing resource', this.#logFields(object));
    return this.#print('replace', signal, async () => {
      const target = await this.#target(object, signal);
      const wanted = { ...target, object: withUpdatedAnnotation(target.object) };
      if (force && dryRun === 'none') return this.#forceReplace(wanted, signal);
      let replaced = wanted.object;
      if (dryRun !== 'client') {
        try {
          replaced = await this.#put(wanted, dryRun, signal);
        } catch (error) {
          throw during('replacing', error);
        }
      }
      return output(replaced, 'replaced', dryRun);
    });
  }

  /** Hands the fields owned by the client-side `from` manager over to the server-side `to` manager. */
  async migrateFieldManager(
    object: KubernetesObject,
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const gvk = gvkOf(object);
    const prefix = `failed to get api resource for ${describeKind(gvk)}`;
    const resource = await this.#resourceFor(gvk, 'patch', prefix, signal);
    const name = nameOf(object);
    const options = { namespace: scoped(resource, namespaceOf(object)), signal };
    for (let attempt = 1; ; attempt++) {
      let current: KubernetesObject;
      try {
        current = await this.#client.get(resource, name, options);
      } catch (error) {
        throw wrap('failed to get fresh object for CSA migration', error);
      }
      const patch = hasUpdateBy(current, from) ? upgradeManagedFields(current, [from], to) : undefined;
      if (!patch) return;
      try {
        await this.#client.patch(resource, name, 'json', patch, options);
        return;
      } catch (error) {
        if (!hasReason(error, 'Conflict') || attempt >= 5) throw error;
      }
      await sleep(10, signal);
    }
  }

  async #run<T>(command: WriteCommand, signal: Signal, work: () => Promise<T>): Promise<T> {
    const release = await this.#gate?.(command, signal);
    try {
      return await work();
    } catch (error) {
      throw cleaned(error);
    } finally {
      release?.();
    }
  }

  /** Runs a command and returns what it prints. */
  async #print(command: WriteCommand, signal: Signal, work: () => Promise<Output>): Promise<string> {
    const { line, warnings } = await this.#run(command, signal, work);
    return [line, warnings.join('')]
      .map((text) => text.trim())
      .filter(Boolean)
      .join('. ');
  }

  #logFields(object: KubernetesObject): Record<string, string> {
    return {
      resource: `${object.kind ?? ''}/${nameOf(object)}`,
      cluster: this.#client.server,
      namespace: namespaceOf(object),
    };
  }

  /**
   * Looks up the resource of an object. `defaultNamespace` is set on namespaced objects that have none, and objects of
   * the cluster lose their namespace.
   */
  async #target(object: KubernetesObject, signal: Signal, defaultNamespace = ''): Promise<Target> {
    const gvk = gvkOf(object);
    const name = nameOf(object);
    let resource: ApiResource;
    try {
      resource = await this.#discovery.resourceFor(gvk, '', signal);
    } catch (error) {
      if (!hasReason(error, 'NotFound')) throw wrap(`unable to recognize ${SOURCE}`, error);
      const version = toApiVersion(gvk.group, gvk.version);
      throw new ArgoError(
        'NOT_FOUND',
        `resource mapping not found for name: ${JSON.stringify(name)} namespace: ${JSON.stringify(namespaceOf(object))} from ${SOURCE}: no matches for kind ${JSON.stringify(gvk.kind)} in version ${JSON.stringify(version)}\nensure CRDs are installed first`,
      );
    }
    const given = namespaceOf(object);
    const namespace = resource.namespaced ? given || defaultNamespace : '';
    const placed = namespace === given ? object : withNamespace(object, namespace);
    return { object: placed, resource, name, namespace };
  }

  #read({ resource, name, namespace }: Target, signal: Signal): Promise<KubernetesObject> {
    return this.#kubectl.get(resource, name, { namespace, signal });
  }

  #post(
    { object, resource, namespace }: Target,
    dryRun: DryRun,
    signal: Signal,
    options: { fieldManager?: string; fieldValidation?: 'Strict' | 'Ignore' } = {},
  ): Promise<KubernetesObject> {
    // The server refuses new objects with a version.
    const { resourceVersion: _version, ...metadata } = object.metadata ?? {};
    return this.#kubectl.create(
      resource,
      { ...object, metadata },
      { ...options, namespace, dryRun: dryRun === 'server', signal },
    );
  }

  /** Overwrites the stored object, whatever its version is, unless the new object names one. */
  async #put(target: Target, dryRun: DryRun, signal: Signal): Promise<KubernetesObject> {
    let { object } = target;
    if (!object.metadata?.resourceVersion) {
      // Without an object to replace, the write itself reports what is wrong.
      const stored = await this.#read(target, signal).catch(() => undefined);
      const resourceVersion = stored?.metadata?.resourceVersion;
      if (resourceVersion !== undefined)
        object = { ...object, metadata: { ...object.metadata, resourceVersion } };
    }
    const { resource, namespace } = target;
    return this.#kubectl.update(resource, object, { namespace, dryRun: dryRun === 'server', signal });
  }

  async #forceReplace(target: Target, signal: Signal): Promise<Output> {
    const { name, namespace, resource } = target;
    try {
      await this.#remove(target, signal);
    } catch (error) {
      throw during('deleting', error);
    }
    await this.#waitUntilGone(target, 5 * 60_000, signal);
    const created = await this.#post(target, 'none', signal);
    const place = resource.namespaced ? ` from ${namespace} namespace` : '';
    const deleted = `${kindName(gvkOf(target.object))} ${JSON.stringify(name)} deleted${place}`;
    const { line, warnings } = output(created, 'replaced', 'none');
    return { line: `${deleted}\n${line}`, warnings };
  }

  async #remove({ resource, name, namespace }: Target, signal: Signal): Promise<void> {
    await this.#kubectl.delete(resource, name, { namespace, propagationPolicy: 'Background', signal });
  }

  async #waitUntilGone(target: Target, timeoutMs: number, signal: Signal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        await this.#read(target, signal);
      } catch (error) {
        if (hasReason(error, 'NotFound')) return;
        throw error;
      }
      if (Date.now() >= deadline) throw new ArgoError('TIMEOUT', 'context deadline exceeded');
      await sleep(Math.min(1000, deadline - Date.now()), signal);
    }
  }

  async #reconcile(object: KubernetesObject, dryRun: DryRun, signal: Signal): Promise<Output> {
    const namespace = namespaceOf(object);
    const isClusterScoped = object.kind === 'ClusterRole' || object.kind === 'ClusterRoleBinding';
    // Kubectl would create a missing namespace, which a sync must not do.
    if (dryRun === 'none' && namespace !== '' && !isClusterScoped) {
      try {
        await this.#kubectl.get({ group: '', version: 'v1', name: 'namespaces' }, namespace, { signal });
      } catch (error) {
        throw wrap(`error getting namespace ${namespace}`, error);
      }
    }
    const target = await this.#target(object, signal);
    const struct = structForObject(object);
    if (!struct)
      throw invalid(`unable to decode ${SOURCE}: no kind "${object.kind}" is registered for ${RBAC}`);
    const typed = decodeStruct(object, struct);
    if (!typed)
      throw invalid(`unable to decode ${SOURCE}: the object does not have the fields of a ${object.kind}`);
    const result = await reconcileRbac(this.#kubectl, target.resource, typed, {
      dryRun: dryRun !== 'none',
      signal,
    });
    const { line } = output(result.object, 'reconciled', dryRun === 'none' ? 'none' : 'client');
    return { line, warnings: [describeReconcile(result)] };
  }

  async #serverSideApply(
    target: Target,
    { dryRun, manager, signal }: Pick<ApplyOptions, 'dryRun' | 'manager' | 'signal'>,
  ): Promise<{ result: KubernetesObject; output: Output }> {
    const { object, resource, name, namespace } = target;
    const write = { namespace, dryRun: dryRun === 'server', fieldManager: manager, signal };
    const send = (): Promise<KubernetesObject> =>
      this.#kubectl.patch(resource, name, 'apply', object, { ...write, force: true });
    let result: KubernetesObject;
    try {
      result = await send();
    } catch (error) {
      if (error instanceof KubernetesApiError && error.statusCode === 415)
        throw new ArgoError(error.code, `Server-side apply not available on the server: (${error.message})`);
      throw error;
    }
    const warnings: string[] = [];
    try {
      const migrated = await this.#migrateLastApplied(target, result, write);
      if (migrated) {
        result = migrated;
        try {
          // Once more, so that fields which left the manifest are removed at last.
          result = await send();
        } catch (error) {
          warnings.push(
            migrationWarning(
              'failed to re-apply configuration after performing Server-Side Apply migration',
              error,
            ),
          );
        }
      }
    } catch (error) {
      warnings.push(migrationWarning('server rejected managed fields migration to Server-Side Apply', error));
    }
    warnings.push(...deletionWarning(result));
    return { result, output: { ...output(result, 'serverside-applied', dryRun), warnings } };
  }

  /** Moves the fields of managers that used client-side apply before. Returns the object if it was changed. */
  async #migrateLastApplied(
    { resource, name }: Target,
    object: KubernetesObject,
    options: { namespace: string; dryRun: boolean; fieldManager: string; signal: Signal },
  ): Promise<KubernetesObject | undefined> {
    const managers = updateManagersOf(object, ['metadata', 'annotations', LAST_APPLIED_ANNOTATION]);
    let current = object;
    for (let attempt = 1; ; attempt++) {
      const patch = upgradeManagedFields(current, managers, options.fieldManager);
      if (!patch) return undefined;
      try {
        return await this.#kubectl.patch(resource, name, 'json', patch, options);
      } catch (error) {
        if (!hasReason(error, 'Conflict') || attempt >= MAX_PATCH_RETRIES) throw error;
      }
      current = await this.#kubectl.get(resource, name, options);
    }
  }

  async #clientSideApply(target: Target, options: ApplyOptions): Promise<Output> {
    const { dryRun, manager, signal } = options;
    const modified = withLastApplied(target.object);
    let current: KubernetesObject;
    try {
      current = await this.#read(target, signal);
    } catch (error) {
      if (!hasReason(error, 'NotFound'))
        throw during(`retrieving current configuration of:\n${describe(target)}\nfrom server for:`, error);
      let created = withoutNulls(modified) as KubernetesObject;
      if (dryRun !== 'client') {
        try {
          created = await this.#post({ ...target, object: created }, dryRun, signal, {
            fieldManager: manager,
          });
        } catch (failure) {
          throw during('creating', failure);
        }
      }
      return output(created, 'created', dryRun);
    }
    const warnings: string[] = [];
    if (annotationOf(current, LAST_APPLIED_ANNOTATION) === undefined) {
      const { resource, name } = target;
      // The spaces are where kubectl prints its own name, which is empty in Argo CD.
      warnings.push(
        `Warning: resource ${resource.name}/${name} is missing the ${LAST_APPLIED_ANNOTATION} annotation which is required by  apply.  apply should only be used on resources created declaratively by either  create --save-config or  apply. The missing annotation will be patched automatically.\n`,
      );
    }
    let outcome: { object: KubernetesObject; isChanged: boolean };
    try {
      outcome = await this.#patch(target, modified, current, options);
    } catch (error) {
      throw during(`applying patch:\n\nto:\n${describe(target)}\nfor:`, error);
    }
    warnings.push(...deletionWarning(outcome.object));
    const { line } = output(outcome.object, outcome.isChanged ? 'configured' : 'unchanged', dryRun);
    return { line, warnings };
  }

  async #patch(
    target: Target,
    modified: KubernetesObject,
    live: KubernetesObject,
    { dryRun, force, manager, signal }: ApplyOptions,
  ): Promise<{ object: KubernetesObject; isChanged: boolean }> {
    if (dryRun === 'client') {
      const { type, patch, struct } = await this.#patchFor(modified, live, signal);
      const object =
        type === 'strategic'
          ? applyStrategicPatch(live, patch, { struct, strict: true })
          : applyMergePatch(live, patch);
      return { object: object as KubernetesObject, isChanged: Object.keys(patch).length > 0 };
    }
    let current = live;
    for (let attempt = 0; ; attempt++) {
      try {
        const { type, patch } = await this.#patchFor(modified, current, signal);
        if (Object.keys(patch).length === 0) return { object: current, isChanged: false };
        const { resource, name, namespace } = target;
        const object = await this.#kubectl.patch(resource, name, type, patch, {
          namespace,
          dryRun: dryRun === 'server',
          fieldManager: manager,
          signal,
        });
        return { object, isChanged: true };
      } catch (error) {
        const isConflict = hasReason(error, 'Conflict');
        if (!isConflict || attempt >= MAX_PATCH_RETRIES) {
          if (force && (isConflict || hasReason(error, 'Invalid'))) {
            const object = await this.#deleteAndCreate(
              { ...target, object: modified },
              current,
              manager,
              signal,
            );
            return { object, isChanged: true };
          }
          throw during('patching', error);
        }
      }
      if (attempt > 0) await sleep(1000, signal);
      current = await this.#read(target, signal);
    }
  }

  /** Builds a patch. The server only has to be asked about kinds and fields that are not part of our Kubernetes. */
  async #patchFor(
    modified: KubernetesObject,
    current: KubernetesObject,
    signal: Signal,
  ): Promise<ReturnType<typeof threeWayPatch> & { struct: StructSchema | undefined }> {
    const known = structForObject(modified);
    const build = (struct: StructSchema | undefined) => ({
      ...threeWayPatch(modified, current, struct),
      struct,
    });
    let problem: unknown;
    if (known)
      try {
        return build(known);
      } catch (error) {
        if (!(error instanceof ArgoError && error.cause instanceof UnknownFieldError)) throw error;
        problem = error;
      }
    const served = await this.#discovery.patchSchemas.structOf(gvkOf(modified), signal);
    if (served)
      try {
        return build(served);
      } catch (error) {
        this.#logger.debug(`cannot use the schema of the server: ${errorMessage(error)}`);
      }
    if (known) throw problem;
    return build(undefined);
  }

  async #deleteAndCreate(
    target: Target,
    original: KubernetesObject,
    manager: string,
    signal: Signal,
  ): Promise<KubernetesObject> {
    await this.#remove(target, signal);
    // The original does not wait here: it fails when the object is still there right after the deletion.
    await this.#waitUntilGone(target, 0, signal);
    try {
      return await this.#post(target, 'none', signal, { fieldManager: manager });
    } catch (error) {
      try {
        await this.#post({ ...target, object: original }, 'none', signal, { fieldManager: manager });
      } catch (restoreError) {
        throw new ArgoError(
          'KUBERNETES_API',
          `An error occurred force-replacing the existing object with the newly provided one:\n\n${errorMessage(error)}.\n\nAdditionally, an error occurred attempting to restore the original object:\n\n${errorMessage(restoreError)}`,
        );
      }
      throw error;
    }
  }
}

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** Cluster-scoped objects may carry a namespace, which must not become part of the URL. */
const scoped = (resource: ApiResource, namespace: string): string => (resource.namespaced ? namespace : '');

function checkApplyOptions({ serverSide, dryRun, force }: ApplyOptions): void {
  const refuse = (message: string): ArgoError => invalid(`error validating options: ${message}`);
  if (serverSide && dryRun === 'client')
    throw refuse("--dry-run=client doesn't work with --server-side (did you mean --dry-run=server instead?)");
  if (!serverSide && force && dryRun === 'server')
    throw refuse('--dry-run=server cannot be used with --force');
}

const kindName = ({ group, kind }: GroupVersionKind): string =>
  group === '' ? kind.toLowerCase() : `${kind.toLowerCase()}.${group}`;

const describeKind = ({ group, version, kind }: GroupVersionKind): string =>
  `${toApiVersion(group, version)}, Kind=${kind}`;

/** Describes an object in errors of kubectl. */
function describe({ object, resource, name }: Target): string {
  const gvk = gvkOf(object);
  const version = `${gvk.group}/${gvk.version}`;
  return `Resource: "${version}, Resource=${resource.name}", GroupVersionKind: "${version}, Kind=${gvk.kind}"\nName: ${JSON.stringify(name)}, Namespace: ${JSON.stringify(namespaceOf(object))}`;
}

function output(object: KubernetesObject, operation: string, dryRun: DryRun): Output {
  const suffix = { none: '', client: ' (dry run)', server: ' (server dry run)' }[dryRun];
  return {
    line: `${kindName(gvkOf(object))}/${nameOf(object) || '<unknown>'} ${operation}${suffix}`,
    warnings: [],
  };
}

const migrationWarning = (what: string, error: unknown): string =>
  `Warning: ${what}. This is non-fatal and will be retried next time you apply. Error: ${errorMessage(error)}\n`;

const deletionWarning = (object: KubernetesObject): string[] =>
  object.metadata?.deletionTimestamp
    ? [`Warning: Detected changes to resource ${nameOf(object)} which is currently being deleted.\n`]
    : [];

/** An error with kubectl's words about what it was doing in front. */
const during = (action: string, error: unknown): ArgoError =>
  withMessage(error, `error when ${action} ${SOURCE}: ${errorMessage(error)}`);

function withMessage(error: unknown, message: string): ArgoError {
  if (error instanceof KubernetesApiError)
    return new KubernetesApiError(message, error.statusCode, error.reason, error.details);
  return new ArgoError(error instanceof ArgoError ? error.code : 'INTERNAL', message, { cause: error });
}

/** Shortens an error like Argo CD shortens the output of kubectl. */
const cleaned = (error: unknown): ArgoError => withMessage(error, cleanKubectlOutput(errorMessage(error)));

/** Cuts the first `map[…]`, up to the last bracket of the line. A regex would take very long for many of them. */
function withoutMap(line: string): string {
  const start = line.indexOf('map[');
  const end = line.lastIndexOf(']');
  return start === -1 || end < start ? line : line.slice(0, start) + line.slice(end + 1);
}

/** Makes an error of kubectl easier to read. */
export function cleanKubectlOutput(text: string): string {
  return text
    .trim()
    .replace(/^(error: )?(error validating|error when creating) "\S+": /, '')
    .split('\n')
    .map(withoutMap)
    .join('\n')
    .replace(/^error when applying patch:.*\nfor: "\S+": /s, '')
    .replaceAll('; if you choose to ignore these errors, turn validation off with --validate=false', '');
}
