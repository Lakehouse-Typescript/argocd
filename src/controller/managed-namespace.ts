/** The namespace of an application, whose labels and annotations Argo CD may manage. */
import type { Application, SyncPolicy } from '../api/types.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import { SYNC_OPTIONS_ANNOTATION } from '../sync/annotations.ts';

/** True for the destination namespace of an application that has metadata for it. */
export const isManagedNamespace = (object: KubernetesObject | undefined, application: Application): boolean =>
  object?.kind === 'Namespace' &&
  nameOf(object) === (application.spec.destination.namespace ?? '') &&
  application.spec.syncPolicy?.managedNamespaceMetadata !== undefined;

/** The namespace as a sync should apply it, or `undefined` when an existing one is to be left alone. */
export function managedNamespace(
  namespace: KubernetesObject,
  live: KubernetesObject | undefined,
  syncPolicy: SyncPolicy | undefined,
): KubernetesObject | undefined {
  const wanted = syncPolicy?.managedNamespaceMetadata;
  if (!wanted) return live ? undefined : namespace;
  const { labels: _, annotations: __, ...metadata } = namespace.metadata ?? {};
  return {
    ...namespace,
    metadata: {
      ...metadata,
      ...(wanted.labels ? { labels: wanted.labels } : {}),
      // A server-side apply leaves other labels and annotations of the namespace alone.
      annotations: { ...wanted.annotations, [SYNC_OPTIONS_ANNOTATION]: 'ServerSideApply=true' },
    },
  };
}
