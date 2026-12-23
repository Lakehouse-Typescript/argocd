/** The ConfigMaps and Secrets of a real cluster. */
import { hasReason } from '../cluster/api-error.ts';
import type { KubeClient } from '../cluster/client.ts';
import { ArgoError } from '../errors.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import type { ObjectEvent, ObjectSource, Selection, SettingsKind } from './object-source.ts';

const typeOf = (kind: SettingsKind) => ({
  group: '',
  version: 'v1',
  name: kind === 'ConfigMap' ? 'configmaps' : 'secrets',
  namespaced: true,
});

const kindOf = (object: KubernetesObject): SettingsKind =>
  object.kind === 'ConfigMap' ? 'ConfigMap' : 'Secret';

/** Gives the settings access to one namespace of a cluster. The caller closes the client. */
export function kubeObjectSource(client: KubeClient, namespace: string): ObjectSource {
  const inNamespace = (signal?: AbortSignal) => ({ namespace, ...(signal && { signal }) });
  return {
    namespace,
    get: (kind, name, signal) => client.get(typeOf(kind), name, inNamespace(signal)),
    async create(object, signal) {
      try {
        return await client.create(typeOf(kindOf(object)), object, inNamespace(signal));
      } catch (error) {
        if (!hasReason(error, 'AlreadyExists')) throw error;
        throw new ArgoError('ALREADY_EXISTS', error.message, { cause: error });
      }
    },
    update: (object, signal) => client.update(typeOf(kindOf(object)), object, inNamespace(signal)),
    async delete(kind, name, signal) {
      await client.delete(typeOf(kind), name, inNamespace(signal));
    },
    watch: (kind, selection, signal) =>
      watch(client, kind, { namespace, signal, ...toListOptions(selection) }),
  };
}

const toListOptions = ({ labelSelector, name }: Selection) => ({
  ...(labelSelector !== undefined && { labelSelector }),
  ...(name !== undefined && { fieldSelector: `metadata.name=${name}` }),
});

async function* watch(
  client: KubeClient,
  kind: SettingsKind,
  selection: { namespace: string; labelSelector?: string; fieldSelector?: string; signal: AbortSignal },
): AsyncGenerator<ObjectEvent, void, undefined> {
  const objects = new Map<string, KubernetesObject>();
  let resourceVersion = '';
  for await (const chunk of client.listAll(typeOf(kind), selection)) {
    for (const item of chunk.items) objects.set(nameOf(item), { ...item, apiVersion: 'v1', kind });
    resourceVersion = chunk.resourceVersion;
  }
  yield { type: 'SYNC', objects: [...objects.values()] };
  for await (const event of client.watchForever(typeOf(kind), { ...selection, resourceVersion }))
    if (event.type !== 'BOOKMARK') yield { type: event.type, object: event.object };
}
