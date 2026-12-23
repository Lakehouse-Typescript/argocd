/** Requests about one resource of an application. */
import type { Application, ResourceAction, ResourceDiff } from '../api/types.ts';
import { stringifyJson } from '../json/index.ts';
import type {
  LinksResponse,
  ManagedResourcesResponse,
  ResourceActionParameters,
  ResourceActionsListResponse,
} from '../rpc/messages.ts';
import { api } from './browser.tsx';
import type { TitledLink } from './lib/links.ts';
import { safeUrl } from './lib/links.ts';
import { path, type Query } from './lib/request.ts';
import type { Resource } from './lib/resource-tree.ts';

const nameOf = ({ metadata }: Application): string => metadata.name ?? '';

/** What names a resource in requests. */
export const resourceQuery = (application: Application, resource: Resource): Query => ({
  appNamespace: application.metadata.namespace,
  namespace: resource.namespace,
  resourceName: resource.name,
  version: resource.version,
  kind: resource.kind,
  group: resource.group,
});

const urlOf = (application: Application, part = ''): string =>
  path`/v1/applications/${nameOf(application)}/resource` + part;

/** The live object as JSON in a string. The server hides the values of secrets. */
export async function getLiveManifest(
  application: Application,
  resource: Resource,
  signal: AbortSignal,
): Promise<string> {
  const { manifest } = await api.get<{ manifest: string }>(urlOf(application), {
    query: resourceQuery(application, resource),
    signal,
  });
  return manifest;
}

/** The desired and the live state of a resource that comes from the sources. */
export async function getManagedResource(
  application: Application,
  resource: Resource,
  signal: AbortSignal,
): Promise<ResourceDiff | undefined> {
  const { group, kind, namespace, name, version } = resource;
  const { items = [] } = await api.get<ManagedResourcesResponse>(
    path`/v1/applications/${nameOf(application)}/managed-resources`,
    {
      query: { appNamespace: application.metadata.namespace, group, kind, namespace, name, version },
      signal,
    },
  );
  return items.find((item) => item.kind === kind && item.name === name);
}

export async function listActions(application: Application, resource: Resource): Promise<ResourceAction[]> {
  const { actions = [] } = await api.get<ResourceActionsListResponse>(urlOf(application, '/actions'), {
    query: resourceQuery(application, resource),
  });
  return actions;
}

export async function runAction(
  application: Application,
  resource: Resource,
  action: string,
  parameters: ResourceActionParameters[],
): Promise<void> {
  await api.post(urlOf(application, '/actions/v2'), {
    ...resourceQuery(application, resource),
    name: nameOf(application),
    action,
    resourceActionParameters: parameters,
  });
}

/** The links that an administrator has configured for resources of this kind. */
export async function listLinks(
  application: Application,
  resource: Resource,
  signal: AbortSignal,
): Promise<TitledLink[]> {
  const { items = [] } = await api.get<LinksResponse>(urlOf(application, '/links'), {
    query: resourceQuery(application, resource),
    signal,
  });
  return items.flatMap(({ title, url }) => {
    const safe = safeUrl(url);
    return safe ? [{ title, url: safe }] : [];
  });
}

export async function deleteResource(
  application: Application,
  resource: Resource,
  options: { force: boolean; orphan: boolean },
): Promise<void> {
  await api.delete(urlOf(application), { query: { ...resourceQuery(application, resource), ...options } });
}

/** Changes the live object with a merge patch. */
export async function patchResource(
  application: Application,
  resource: Resource,
  patch: object,
): Promise<void> {
  // The body is the patch as a JSON string, not as an object.
  await api.post(urlOf(application), stringifyJson(patch), {
    query: { ...resourceQuery(application, resource), patchType: 'application/merge-patch+json' },
  });
}
