/** Finds the resource for the kind of an object. */
import type { KubeClient, ResourceType } from '../../../src/cluster/client.ts';
import { Discovery } from '../../../src/cluster/discovery.ts';

const known = new Map<string, ResourceType>();

/** Asks the cluster again for a kind that it did not have before. */
export async function toResourceType(
  client: KubeClient,
  { group = '', version = '', kind = '' }: { group?: string; version?: string; kind?: string },
): Promise<ResourceType> {
  const key = [group, version, kind].join('/');
  if (!known.has(key))
    for (const { resources } of await new Discovery(client).groupVersions())
      for (const resource of resources)
        if (!resource.name.includes('/'))
          known.set([resource.group, resource.version, resource.kind].join('/'), resource);
  const type = known.get(key);
  if (!type) throw new Error(`the cluster has no ${key}`);
  return type;
}
