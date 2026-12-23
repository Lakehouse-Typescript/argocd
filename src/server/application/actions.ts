/** Runs scripts on resources that restart, scale or otherwise change them. */
import type { Application, AppProject, ResourceNode } from '../../api/types.ts';
import { type JsonObject, setOwn } from '../../json/index.ts';
import { createMergePatch } from '../../json/patch.ts';
import { gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../../kube/types.ts';
import {
  executeResourceAction,
  executeResourceActionDiscovery,
  getResourceAction,
  getResourceActionDiscovery,
  type ImpactedResource,
  overrideKey,
  type ResourceOverrides,
} from '../../lua/index.ts';
import { isResourcePermitted } from '../../project/index.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { decodeYaml, flag, list, struct, text } from '../../settings/go-decode.ts';
import type { ClusterAccess } from '../cluster-clients.ts';
import { asGoWrites, invalid, type Parts, step } from './context.ts';
import { nameOfUser } from './finder.ts';
import { findLiveResource, isNotFound, readLive, servedAs } from './resources.ts';
import { destinationOf } from './state.ts';
import { recordForApplication, recordForResource } from './user-events.ts';

/** The object that an action works on. */
export interface Subject {
  readonly object: KubernetesObject;
  /** Missing when it is the application itself. */
  readonly node?: ResourceNode;
  readonly application: Application;
  readonly project: AppProject;
  readonly access: ClusterAccess;
}

/** Finds the object that a request is about: a resource of an application, or the application itself. */
export async function findSubject(
  parts: Parts,
  action: string,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<Subject> {
  const { kind, group, name, resourceName } = request;
  if (kind !== 'Application' || group !== 'argoproj.io' || name !== resourceName) {
    const live = await findLiveResource(parts, action, request, call);
    return { ...live, object: await readLive(live, call) };
  }
  const found = await parts.finder.known(call, action, request);
  const { access } = await destinationOf(parts.context, found.application, found.project);
  const object = {
    ...asGoWrites('v1alpha1.Application', found.application),
    apiVersion: 'argoproj.io/v1alpha1',
    kind,
  };
  return { ...found, access, object };
}

const DEFINITION = struct('v1alpha1.ResourceActionDefinition', { name: text, 'action.lua': text });
const ACTIONS = struct('v1alpha1.ResourceActions', {
  'discovery.lua': text,
  definitions: list(DEFINITION),
  mergeBuiltinActions: flag,
});

/** The actions that the settings have for the kind of an object. */
function customActions({ context: { settings } }: Parts, object: KubernetesObject): ResourceOverrides {
  const key = overrideKey(object);
  const yaml = settings.getResourceOverrides().get(key)?.Actions ?? '';
  if (yaml === '') return {};
  const { definitions = [], ...actions } = decodeYaml(yaml, ACTIONS) ?? {};
  const named = definitions.map(({ name = '', 'action.lua': script = '' }) => ({
    name,
    'action.lua': script,
  }));
  return Object.fromEntries([[key, { actions: { ...actions, definitions: named } }]]);
}

/** The actions that there are for a resource. */
export async function listResourceActions(
  parts: Parts,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<messages.ResourceActionsListResponse> {
  const { object } = await findSubject(parts, 'get', request, call);
  const actions = await step('error getting available actions', async () => {
    const scripts = await step('error getting Lua discovery script', () =>
      getResourceActionDiscovery(object, customActions(parts, object)),
    );
    if (scripts.length === 0) return [];
    return step('error executing Lua discovery script', () =>
      executeResourceActionDiscovery(object, scripts),
    );
  });
  return { actions };
}

/** Runs an action of an older client, which cannot send parameters. */
export function runResourceAction(
  parts: Parts,
  request: messages.ResourceActionRunRequest,
  call: ServerCall,
): Promise<messages.ApplicationResponse> {
  const { action, name, appNamespace, project } = request;
  parts.context.logger.warn(
    'RunResourceAction was called. RunResourceAction is deprecated and will be removed in a future release. Use RunResourceActionV2 instead.',
    { action, application: name, 'app-namespace': appNamespace, project, user: nameOfUser(call) },
  );
  return runResourceActionV2(parts, request, call);
}

/**
 * Runs an action. The script says which objects shall be changed or created; nothing happens before all of them are
 * known to be permitted.
 */
export async function runResourceActionV2(
  parts: Parts,
  request: messages.ResourceActionRunRequestV2,
  call: ServerCall,
): Promise<messages.ApplicationResponse> {
  const { context, finder } = parts;
  const { group = '', kind = '', action = '', resourceActionParameters = [] } = request;
  const subject = await findSubject(parts, `action/${group}/${kind}/${action}`, request, call);
  const { object, node, application, access } = subject;
  const { actionLua } = await step('error getting Lua resource action', () =>
    getResourceAction(object, action, customActions(parts, object)),
  );
  const parameters: Record<string, string> = {};
  for (const { name = '', value = '' } of resourceActionParameters) setOwn(parameters, name, value);
  const impacted = await step('error executing Lua resource action', () =>
    executeResourceAction(object, actionLua, parameters),
  );

  const project = finder.projectOf(application);
  await prepare(parts, { ...subject, project }, impacted, call);
  for (const { operation, resource } of impacted) {
    if (operation === 'patch') await patch(access, object, resource, call);
    if (operation === 'create')
      await step('error creating resource', () => create(access, resource, false, call));
  }

  const event = `ran action ${action}`;
  if (node === undefined) {
    await recordForApplication(context, application, 'ResourceActionRan', event, call);
    return {};
  }
  const target = `${node.group ?? ''}/${node.kind ?? ''}/${node.name ?? ''}`;
  await recordForApplication(
    context,
    application,
    'ResourceActionRan',
    `${event} on resource ${target}`,
    call,
  );
  await recordForResource(context, node, 'ResourceActionRan', event, call);
  return {};
}

/** Checks everything that an action wants to do, so that it is less likely to stop in the middle. */
async function prepare(
  { context: { database } }: Parts,
  { application, project, access }: Subject,
  impacted: readonly ImpactedResource[],
  call: ServerCall,
): Promise<void> {
  const cluster = await database.getDestinationCluster(application.spec.destination);
  for (const { operation, resource } of impacted) {
    const { group, kind } = gvkOf(resource);
    const [name, namespace] = [nameOf(resource), namespaceOf(resource)];
    const isPermitted = await step('error checking resource permissions', () =>
      isResourcePermitted(project, { group, kind, name, namespace }, cluster, (projectName) =>
        database.getProjectClusters(projectName),
      ),
    );
    if (!isPermitted)
      throw invalid(`application is not permitted to manage ${group}/${kind}/${name} in ${namespace}`);
    if (operation === 'create') await create(access, resource, true, call);
  }
}

async function create(
  access: ClusterAccess,
  resource: KubernetesObject,
  dryRun: boolean,
  { signal }: ServerCall,
): Promise<void> {
  const { type, namespace } = await servedAs(
    access,
    gvkOf(resource),
    'create',
    namespaceOf(resource),
    signal,
  );
  await access.client.create(type, resource, { namespace, dryRun, signal });
}

/** Sends the changes that an action has made to the live object. */
async function patch(
  access: ClusterAccess,
  live: KubernetesObject,
  wanted: KubernetesObject,
  { signal }: ServerCall,
): Promise<void> {
  let changes: JsonObject = createMergePatch(live, wanted);
  if (Object.keys(changes).length === 0) return;
  const send = (subresource: '' | 'status'): Promise<unknown> =>
    step('error patching resource', async () => {
      const target = await servedAs(access, gvkOf(wanted), 'patch', namespaceOf(wanted), signal);
      const options = { namespace: target.namespace, subresource, signal };
      return access.client.patch(target.type, nameOf(wanted), 'merge', changes, options);
    });
  if (Object.hasOwn(changes, 'status')) {
    // Many kinds have the status as a subresource, and ignore it in changes of the object itself.
    const isSubresource = await send('status').then(
      () => true,
      (error: unknown) => {
        if (isNotFound(error)) return false;
        throw error;
      },
    );
    if (isSubresource) {
      const { status: _, ...others } = changes;
      changes = others;
      if (Object.keys(changes).length === 0) return;
    }
  }
  await send('');
}
