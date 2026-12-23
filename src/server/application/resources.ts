/** Works with single resources of an application in its cluster. */
import type { Application, ApplicationTree, AppProject, ResourceNode } from '../../api/types.ts';
import type { KubeClient, PatchType, ResourceType } from '../../cluster/client.ts';
import { isArgoError } from '../../errors.ts';
import { stringifyJson } from '../../json/index.ts';
import type { GroupVersionKind, KubernetesObject } from '../../kube/types.ts';
import { appInstanceName } from '../../project/index.ts';
import { parseUserJson } from '../../repo/json-text.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { causeText, StatusError } from '../../settings/index.ts';
import { permissionDenied } from '../access.ts';
import type { ClusterAccess } from '../cluster-clients.ts';
import { toEventList } from '../events.ts';
import { invalid, type Parts, step } from './context.ts';
import type { ApplicationReference, FoundApplication } from './finder.ts';
import { Flag } from './flag.ts';
import { withHiddenValues } from './manifests.ts';
import { destinationOf } from './state.ts';
import { recordForApplication } from './user-events.ts';

/** A resource of an application that exists in the cluster. */
export interface LiveResource {
  readonly node: ResourceNode;
  readonly application: Application;
  readonly project: AppProject;
  readonly access: ClusterAccess;
}

/** The kind of a resource as the cluster shall serve it. */
export const gvkOfNode = ({ group = '', version = '', kind = '' }: ResourceNode): GroupVersionKind => ({
  group,
  version,
  kind,
});

const isDenied = (error: unknown): boolean =>
  error instanceof StatusError &&
  error.status === 'PermissionDenied' &&
  error.message === permissionDenied().message;

/**
 * Finds the application if the user may do something with one of its resources. Policies can allow to update and delete
 * all resources of an application, or only some: with `update/apps/Deployment/guestbook/web`.
 */
async function findForResource(
  { context, finder }: Parts,
  action: string,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<FoundApplication> {
  if (action !== 'update' && action !== 'delete') return finder.known(call, action, request);
  const { group = '', kind = '', namespace = '', resourceName = '' } = request;
  const forResource = `${action}/${group}/${kind}/${namespace}/${resourceName}`;
  if (context.settings.isApplicationFineGrainedRbacInheritanceDisabled())
    return finder.known(call, forResource, request);
  try {
    return await finder.known(call, action, request);
  } catch (error) {
    if (!isDenied(error)) throw error;
    return finder.known(call, forResource, request);
  }
}

/** Finds a resource and connects to its cluster. It must belong to the application and exist. */
export async function findLiveResource(
  parts: Parts,
  action: string,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<LiveResource> {
  const { group = '', kind = '', namespace = '', resourceName = '', name = '' } = request;
  const { application, project } = await findForResource(parts, action, request, call);
  const tree = await step('error getting app resources', () => parts.states.tree(application, call));
  const node = findNode(tree, { group, kind, namespace, name: resourceName });
  if (!node?.uid) {
    const message = `${kind} ${group} ${resourceName} not found as part of application ${name}`;
    throw new StatusError('InvalidArgument', message);
  }
  const { access } = await destinationOf(parts.context, application, project);
  return { node, application, project, access };
}

const allNodes = ({ nodes = [], orphanedNodes = [] }: ApplicationTree): ResourceNode[] => [
  ...nodes,
  ...orphanedNodes,
];

const findNode = (
  tree: ApplicationTree,
  wanted: Record<'group' | 'kind' | 'namespace' | 'name', string>,
): ResourceNode | undefined =>
  allNodes(tree).find(
    ({ group = '', kind = '', namespace = '', name = '' }) =>
      group === wanted.group &&
      kind === wanted.kind &&
      namespace === wanted.namespace &&
      name === wanted.name,
  );

/** How the cluster serves a kind, and the namespace for requests: empty for resources that are in none. */
export async function servedAs(
  { operations }: ClusterAccess,
  gvk: GroupVersionKind,
  verb: string,
  namespace: string,
  signal: AbortSignal,
): Promise<{ type: ResourceType; namespace: string }> {
  const type = await step('failed to get api resource', () => operations.apiResource(gvk, verb, signal));
  return { type, namespace: type.namespaced ? namespace : '' };
}

/** Reads the resource from the cluster. */
export const readLive = ({ access, node }: LiveResource, { signal }: ServerCall): Promise<KubernetesObject> =>
  step('error getting resource', () =>
    access.operations.get(gvkOfNode(node), node.name ?? '', node.namespace ?? '', signal),
  );

/** Returns a resource as JSON, with the values of secrets hidden. */
export async function getResource(
  parts: Parts,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<messages.ApplicationResourceResponse> {
  const live = await findLiveResource(parts, 'get', request, call);
  const node = request.version ? { ...live.node, version: request.version } : live.node;
  const object = await readLive({ ...live, node }, call);
  return { manifest: stringifyJson(await withHiddenValues(object, parts.context)) };
}

const PATCH_TYPES: ReadonlyMap<string, PatchType> = new Map([
  ['application/json-patch+json', 'json'],
  ['application/merge-patch+json', 'merge'],
  ['application/strategic-merge-patch+json', 'strategic'],
]);

function decodedPatch(text: string): unknown {
  try {
    return parseUserJson(text);
  } catch (error) {
    throw new StatusError('InvalidArgument', `error decoding patch: ${causeText(error)}`);
  }
}

/** Changes a resource in the cluster and returns it. */
export async function patchResource(
  parts: Parts,
  request: messages.ApplicationResourcePatchRequest,
  call: ServerCall,
): Promise<messages.ApplicationResourceResponse> {
  const { node, application, access } = await findLiveResource(parts, 'update', request, call);
  const { name = '', namespace = '', group = '', kind = '' } = node;
  let patched: KubernetesObject;
  try {
    const target = await servedAs(access, gvkOfNode(node), 'patch', namespace, call.signal);
    const type = PATCH_TYPES.get(request.patchType);
    if (type === undefined)
      throw invalid(
        `the body of the request was in an unknown format - accepted media types include: ${[...PATCH_TYPES.keys()].join(', ')}`,
      );
    const patch = decodedPatch(request.patch ?? '');
    const options = { namespace: target.namespace, signal: call.signal };
    patched = await access.client.patch(target.type, name, type, patch, options);
  } catch (error) {
    // The error of Kubernetes may quote the values.
    if (kind === 'Secret' && group === '') throw invalid(`failed to patch Secret ${namespace}/${name}`);
    return step('error patching resource', () => {
      throw error;
    });
  }
  const action = `patched resource ${nameInEvents(request)}`;
  await recordForApplication(parts.context, application, 'ResourceUpdated', action, call);
  return { manifest: stringifyJson(await withHiddenValues(patched, parts.context)) };
}

const nameInEvents = ({
  group = '',
  kind = '',
  resourceName = '',
}: Pick<messages.ApplicationResourceRequest, 'group' | 'kind' | 'resourceName'>): string =>
  `${group}/${kind} '${resourceName}'`;

/** Deletes a resource from the cluster. */
export async function deleteResource(
  parts: Parts,
  request: messages.ApplicationResourceDeleteRequest,
  call: ServerCall,
): Promise<messages.ApplicationResponse> {
  const { node, application, access } = await findLiveResource(parts, 'delete', request, call);
  const { orphan = false, force = false } = request;
  const { signal } = call;
  await step('error deleting resource', async () => {
    const { type, namespace } = await servedAs(
      access,
      gvkOfNode(node),
      'delete',
      node.namespace ?? '',
      signal,
    );
    await access.client.delete(type, node.name ?? '', {
      namespace,
      signal,
      propagationPolicy: orphan ? 'Orphan' : force ? 'Background' : 'Foreground',
      ...(force && !orphan && { gracePeriodSeconds: 0 }),
    });
  });
  const action = `deleted resource ${nameInEvents(request)}`;
  await recordForApplication(parts.context, application, 'ResourceDeleted', action, call);
  return {};
}

const applicationOf = ({
  applicationName,
  appNamespace,
  project,
}: messages.ResourcesQuery): ApplicationReference => ({ name: applicationName, appNamespace, project });

/** Everything that belongs to an application. */
export async function getResourceTree(
  { finder, states }: Parts,
  query: messages.ResourcesQuery,
  call: ServerCall,
): Promise<ApplicationTree> {
  const { application } = await finder.known(call, 'get', applicationOf(query));
  return states.tree(application, call);
}

/** Yields the tree of an application after each change. When the client is slow, it does not get every version. */
export async function* watchResourceTree(
  { context, finder }: Parts,
  query: messages.ResourcesQuery,
  call: ServerCall,
): AsyncGenerator<ApplicationTree, void, undefined> {
  const { application } = await finder.known(call, 'get', applicationOf(query));
  const { name = '', namespace = '' } = application.metadata;
  const instance = appInstanceName(name, namespace, context.namespace);
  const changed = new Flag();
  const stop = new AbortController();
  const signal = AbortSignal.any([call.signal, stop.signal]);
  let failure: { error: unknown } | undefined;
  const following = context.appState
    .onManagedResourcesChanged(instance, async () => changed.raise(), signal)
    .catch((error: unknown) => {
      failure = { error };
    })
    .finally(() => {
      stop.abort();
      changed.raise();
    });
  try {
    while (true) {
      await changed.wait();
      if (failure !== undefined) throw failure.error;
      if (signal.aborted) return;
      yield await step('error getting app resource tree', async () => {
        const tree = await context.appState.getResourcesTree(instance);
        if (tree === undefined) throw invalid('cache: key is missing');
        return tree;
      });
    }
  } finally {
    stop.abort();
    await following;
  }
}

/** The wanted and the live state of the resources that fit the query. */
export async function getManagedResources(
  { finder, states }: Parts,
  query: messages.ResourcesQuery,
  call: ServerCall,
): Promise<messages.ManagedResourcesResponse> {
  const { application } = await finder.known(call, 'get', applicationOf(query));
  const resources = await step('error getting cached app managed resources', () =>
    states.managedResources(application, call),
  );
  const fits = (wanted: string | undefined, value: string | undefined): boolean =>
    !wanted || wanted === (value ?? '');
  const items = resources.filter(
    ({ hook = false, name, namespace, group, kind }) =>
      !hook &&
      fits(query.name, name) &&
      fits(query.namespace, namespace) &&
      fits(query.group, group) &&
      fits(query.kind, kind),
  );
  return items.length === 0 ? {} : { items };
}

const EVENTS: ResourceType = { group: '', version: 'v1', name: 'events', namespaced: true };

/** Kubernetes events about an application, or about one of its resources. */
export async function listResourceEvents(
  { context, finder, states }: Parts,
  query: messages.ApplicationResourceEventsQuery,
  call: ServerCall,
): Promise<messages.EventList> {
  const { name = '', resourceName = '', resourceNamespace = '', resourceUID = '' } = query;
  const { application, project } = await finder.known(call, 'get', query);
  let client = context.kube;
  const { metadata } = application;
  let subject = { name: metadata.name ?? '', namespace: metadata.namespace ?? '', uid: metadata.uid ?? '' };
  if (resourceName !== '' || resourceUID !== '') {
    const tree = await step('error getting app resources', () => states.tree(application, call));
    subject = { name: resourceName, namespace: resourceNamespace, uid: resourceUID };
    const isPart = allNodes(tree).some(
      (node) =>
        (node.uid ?? '') === subject.uid &&
        (node.name ?? '') === subject.name &&
        (node.namespace ?? '') === subject.namespace,
    );
    if (!isPart) {
      const message = `${resourceName} not found as part of application ${name}`;
      throw new StatusError('InvalidArgument', message);
    }
    ({ client } = (await destinationOf(context, application, project)).access);
  }
  return eventsOf(client, subject, call.signal);
}

/** The events that Kubernetes has about an object. */
export async function eventsOf(
  client: Pick<KubeClient, 'list'>,
  subject: { readonly name: string; readonly namespace: string; readonly uid: string },
  signal: AbortSignal,
): Promise<messages.EventList> {
  const fieldSelector = Object.entries(subject)
    .map(([field, value]) => `involvedObject.${field}=${escapeSelector(value)}`)
    .join(',');
  const options = { namespace: subject.namespace, fieldSelector, signal };
  return toEventList(await step('error listing resource events', () => client.list(EVENTS, options)));
}

const escapeSelector = (value: string): string => value.replace(/[\\,=]/g, (char) => `\\${char}`);

/** True when a resource could not be found. */
export const isNotFound = (error: unknown): boolean => isArgoError(error, 'NOT_FOUND');
