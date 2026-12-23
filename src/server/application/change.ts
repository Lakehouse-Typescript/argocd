/** Creates, changes and deletes applications. */
import type { Application, ApplicationSpec, AppProject } from '../../api/types.ts';
import {
  formatConditions,
  hasFinalizer,
  hasMultipleSources,
  projectOf,
  RESOURCE_FINALIZERS,
  RESOURCES_FINALIZER,
} from '../../application/index.ts';
import { hasReason } from '../../cluster/api-error.ts';
import { isArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { equalJson, stringifyJson } from '../../json/index.ts';
import { annotationsOf, labelsOf } from '../../kube/types.ts';
import {
  namespaceNotPermittedError,
  normalizeApplicationSpec,
  validateManagedByUrl,
  validatePermissions,
  validateRepositories,
} from '../../project/index.ts';
import { fromJson, type messages, messageType, type ServerCall } from '../../rpc/index.ts';
import { causeText, StatusError } from '../../settings/index.ts';
import { isSameSpec } from '../spec-difference.ts';
import { asGoWrites, invalid, type Parts, step } from './context.ts';
import { applyPatch, mergePatch, parseJsonPatch } from './json-patch.ts';
import { apiVersionsOf } from './manifests.ts';
import { recordForApplication } from './user-events.ts';

/** Creates an application. If there is one with this name already, it has to be the same, or `upsert` changes it. */
export async function createApplication(
  parts: Parts,
  { application, upsert = false, validate = true }: messages.ApplicationCreateRequest,
  call: ServerCall,
): Promise<Application> {
  const { context, finder } = parts;
  if (!application) throw invalid('error creating application: application is nil in request');
  finder.require(call, 'create', application);
  return context.projectLocks.shared(projectOf(application), async () => {
    const project = finder.projectOf(application);
    const wanted = await step('error while validating and normalizing app', () =>
      validated(parts, application, project, validate, call),
    );
    const { name = '' } = wanted.metadata;
    const namespace = finder.namespaceOf(wanted.metadata.namespace);
    if (!finder.isEnabled(namespace)) throw namespaceNotPermittedError(namespace);
    const created = await parts.objects
      .create(namespace, withoutOperation(parts, wanted), call.signal)
      .catch((error: unknown) => {
        if (hasReason(error, 'AlreadyExists')) return undefined;
        return failed('error creating application', error);
      });
    if (created !== undefined) {
      await recordForApplication(context, created, 'ResourceCreated', 'created application', call);
      await parts.changes.untilKnown(created, call.signal);
      return created;
    }
    const existing = context.applications.get(`${namespace}/${name}`);
    if (existing === undefined) {
      const problem = `applications.argoproj.io ${quote(name)} not found`;
      const message = `unable to check existing application details (${namespace}): ${problem}`;
      throw new StatusError('Internal', message);
    }
    if (isSameApplication(existing, wanted)) return existing;
    if (!upsert) {
      const message = 'existing application spec is different, use upsert flag to force update';
      throw new StatusError('InvalidArgument', message);
    }
    finder.require(call, 'update', wanted);
    return step('error updating application', () => store(parts, existing, wanted, true, call));
  });
}

const failed = (context: string, error: unknown): Promise<never> =>
  step(context, () => {
    throw error;
  });

/** Manifests in an operation could get around the rules for syncs, so only `Sync` may start one. */
function withoutOperation(
  { context: { logger } }: Parts,
  { operation, ...application }: Application,
): Application {
  if (operation === undefined) return application;
  const { name, namespace } = application.metadata;
  const message =
    'User attempted to set operation on application creation. This could have allowed them to bypass branch protection rules by setting manifests directly. Ignoring the set operation.';
  logger.warn(message, { application: name, 'app-namespace': namespace, security: 1 });
  return application;
}

const isSameApplication = (a: Application, b: Application): boolean =>
  isSameSpec('v1alpha1.ApplicationSpec', a.spec, b.spec) &&
  equalJson(labelsOf(a), labelsOf(b)) &&
  equalJson(annotationsOf(a), annotationsOf(b)) &&
  equalJson(a.metadata.finalizers ?? [], b.metadata.finalizers ?? []);

/** Replaces the settings of an application; its status stays. */
export async function updateApplication(
  parts: Parts,
  { application, validate = true, project }: messages.ApplicationUpdateRequest,
  call: ServerCall,
): Promise<Application> {
  if (!application) throw invalid('error updating application: application is nil in request');
  parts.finder.require(call, 'update', application);
  return validateAndStore(parts, application, project, validate, call);
}

/** Replaces the spec of an application. */
export async function updateSpec(
  parts: Parts,
  { name, spec, validate = true, appNamespace, project }: messages.ApplicationUpdateSpecRequest,
  call: ServerCall,
): Promise<ApplicationSpec> {
  if (!spec) throw invalid('error updating application spec: spec is nil in request');
  const { application } = await parts.finder.stored(call, 'update', { name, appNamespace, project });
  const updated = await step('error validating and updating app', () =>
    validateAndStore(parts, { ...application, spec }, project, validate, call),
  );
  return updated.spec;
}

/** Changes an application with a patch. */
export async function patchApplication(
  parts: Parts,
  { name, patch = '', patchType = '', appNamespace, project }: messages.ApplicationPatchRequest,
  call: ServerCall,
): Promise<Application> {
  const { application } = await parts.finder.stored(call, 'get', { name, appNamespace, project });
  parts.finder.require(call, 'update', application);
  // The original does not know the type of what it has read.
  const { apiVersion: _, kind: _kind, ...document } = asGoWrites('v1alpha1.Application', application);
  let patched: unknown;
  switch (patchType) {
    case '':
    case 'json': {
      const operations = await step('error decoding json patch', () => parseJsonPatch(patch));
      patched = await step('error applying patch', () => applyPatch(document, operations));
      break;
    }
    case 'merge':
      patched = await step('error calculating merge patch', () => mergePatch(document, patch));
      break;
    default:
      throw new StatusError('InvalidArgument', `Patch type '${patchType}' is not supported`);
  }
  const wanted = await step('error unmarshaling patched app', () => applicationFrom(patched));
  return validateAndStore(parts, wanted, project, true, call);
}

/** Reads an application that a patch may have broken. */
function applicationFrom(document: unknown): Application {
  const application = fromJson(messageType('v1alpha1.Application'), stringifyJson(document));
  // A patch can remove everything. The checks find that out when at least these are there.
  return { metadata: {}, spec: { destination: {}, project: '' }, ...application };
}

async function validateAndStore(
  parts: Parts,
  wanted: Application,
  currentProject: string | undefined,
  validate: boolean,
  call: ServerCall,
): Promise<Application> {
  const { context, finder } = parts;
  return context.projectLocks.shared(projectOf(wanted), async () => {
    const { name, namespace: appNamespace } = wanted.metadata;
    const reference = { name, appNamespace, project: currentProject };
    const { application, project } = await finder.stored(call, 'update', reference);
    const checked = await step('error validating and normalizing app', () =>
      validated(parts, wanted, project, validate, call),
    );
    return step('error updating application', () => store(parts, application, checked, false, call));
  });
}

/** Whether an application can be deployed, and whether the user may bring it into its project. Normalizes its spec. */
async function validated(
  parts: Parts,
  application: Application,
  currentProject: AppProject,
  withRepositories: boolean,
  call: ServerCall,
): Promise<Application> {
  const { context, finder, objects } = parts;
  const { spec } = application;
  const { name = '' } = application.metadata;
  if (name === '') throw invalid('resource name may not be empty');
  checkSourceNames(name, spec);

  const namespace = finder.namespaceOf(application.metadata.namespace);
  const existing = await objects.get(namespace, name, call.signal).catch((error: unknown) => {
    if (isArgoError(error, 'NOT_FOUND')) return undefined;
    return failed('error getting application by name', error);
  });
  let project = currentProject;
  if (existing !== undefined && projectOf(existing) !== projectOf(application)) {
    finder.require(call, 'create', application);
    finder.require(call, 'update', existing);
    project = finder.projectOf(application);
  }

  try {
    await context.database.getDestinationCluster(spec.destination);
  } catch (error) {
    const message = `application destination spec for ${name} is invalid: ${causeText(error)}`;
    throw new StatusError('InvalidArgument', message, { cause: error });
  }
  const check = (conditions: Parameters<typeof formatConditions>[0]): void => {
    if (conditions.length === 0) return;
    const message = `application spec for ${name} is invalid: ${formatConditions(conditions)}`;
    throw new StatusError('InvalidArgument', message);
  };
  if (withRepositories)
    check(
      await step('error validating the repo', () => checkRepositories(parts, application, project, call)),
    );
  check(
    await step('error validating project permissions', () =>
      validatePermissions(spec, project, context.database),
    ),
  );
  check(validateManagedByUrl(application));
  return { ...application, spec: normalizeApplicationSpec(spec) };
}

function checkSourceNames(application: string, spec: ApplicationSpec): void {
  if (!hasMultipleSources(spec)) return;
  const names = new Set<string>();
  for (const { name = '' } of spec.sources ?? []) {
    if (name !== '' && names.has(name))
      throw invalid(`application ${application} has duplicate source name: ${name}`);
    names.add(name);
  }
}

const checkRepositories = (
  { context: { clusters, database, logger, repoService, settings } }: Parts,
  application: Application,
  project: AppProject,
  { signal }: ServerCall,
): ReturnType<typeof validateRepositories> =>
  validateRepositories(application, project, {
    settings,
    database,
    repoService,
    getServerVersion: async (cluster) => clusters.get(cluster).discovery.kubeVersion(signal),
    getApiVersions: async (cluster) => apiVersionsOf(clusters.get(cluster), signal),
    signal,
    logger,
  });

const MAX_CONFLICTS = 10;

/** Writes the settings of `wanted` to an application, and again if somebody else changes it at the same time. */
async function store(
  parts: Parts,
  existing: Application,
  wanted: Application,
  isMerge: boolean,
  call: ServerCall,
): Promise<Application> {
  const { context, objects } = parts;
  let current = existing;
  for (let attempt = 0; attempt < MAX_CONFLICTS; attempt++) {
    const { name = '', namespace = '' } = current.metadata;
    const next: Application = {
      ...current,
      metadata: {
        ...current.metadata,
        labels: { ...(isMerge && labelsOf(current)), ...labelsOf(wanted) },
        annotations: { ...(isMerge && annotationsOf(current)), ...annotationsOf(wanted) },
        finalizers: wanted.metadata.finalizers ?? [],
      },
      spec: wanted.spec,
    };
    try {
      const updated = await objects.update(next, call.signal);
      await recordForApplication(context, next, 'ResourceUpdated', 'updated application spec', call);
      await parts.changes.untilKnown(updated, call.signal);
      return updated;
    } catch (error) {
      if (!isArgoError(error, 'CONFLICT')) throw error;
    }
    current = await step('error getting application', () => objects.get(namespace, name, call.signal));
  }
  throw new StatusError('Internal', 'Failed to update application. Too many conflicts');
}

/** The finalizer for the way in which the resources of an application are deleted. */
function finalizerOf(propagationPolicy: string): string {
  const policy = propagationPolicy.toLowerCase();
  if (policy === '') return RESOURCES_FINALIZER;
  if (policy === 'background' || policy === 'foreground') return `${RESOURCES_FINALIZER}/${policy}`;
  throw new StatusError('InvalidArgument', `invalid propagation policy: ${propagationPolicy}`);
}

/** The finalizers that an application must get before its deletion, or undefined if they are right already. */
function finalizersForDeletion(
  application: Application,
  cascade: boolean,
  propagationPolicy: string,
): string[] | undefined {
  const { finalizers = [], deletionTimestamp } = application.metadata;
  if (cascade) {
    const finalizer = finalizerOf(propagationPolicy);
    // Kubernetes does not take new finalizers for an object that is being deleted.
    const isReady = hasFinalizer(application, finalizer) || deletionTimestamp !== undefined;
    return isReady ? undefined : [...finalizers, finalizer];
  }
  if (propagationPolicy !== '') {
    const message = 'cannot set propagation policy when cascading is disabled';
    throw new StatusError('InvalidArgument', message);
  }
  const others = finalizers.filter((finalizer) => !RESOURCE_FINALIZERS.includes(finalizer));
  return others.length === finalizers.length ? undefined : others;
}

/** Deletes an application, together with its resources unless `cascade` is false. */
export async function deleteApplication(
  { context, finder, objects }: Parts,
  request: messages.ApplicationDeleteRequest,
  call: ServerCall,
): Promise<messages.ApplicationResponse> {
  const { name = '', cascade = true, propagationPolicy = '' } = request;
  const namespace = finder.namespaceOf(request.appNamespace);
  const { application } = await finder.stored(call, 'get', request);
  await context.projectLocks.shared(application.spec.project ?? '', async () => {
    finder.require(call, 'delete', application);
    const finalizers = finalizersForDeletion(application, cascade, propagationPolicy);
    if (finalizers !== undefined)
      await step('error patching application with finalizers', () =>
        objects.patch(namespace, name, 'merge', { metadata: { finalizers } }, call.signal),
      );
    await step('error deleting application', () => objects.delete(namespace, name, call.signal));
    await recordForApplication(context, application, 'ResourceDeleted', 'deleted application', call);
  });
  return {};
}
