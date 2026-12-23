/** Tells the resources of an application from copies of them that other controllers made. */
import type { Application } from '../api/types.ts';
import {
  gvkOf,
  type KubernetesObject,
  nameOf,
  namespaceOf,
  type ResourceKey,
  resourceKeyOf,
} from '../kube/types.ts';
import { type AppInstanceValue, appInstanceValueOf, getAppInstance } from '../tracking/index.ts';

/**
 * False when the tracking annotation of the live object is about another object. That happens when a controller copies
 * the annotations of an object to those it creates. Labels do not say which object they are about.
 */
export function isSelfReferenced(
  target: KubernetesObject | undefined,
  live: KubernetesObject | undefined,
  trackingMethod: string,
  installationId: string,
): boolean {
  if (!live || trackingMethod === 'label') return true;
  // The target has the group that the annotation will name after the next sync.
  const instance = target
    ? appInstanceValueOf(target, '', '')
    : getAppInstance(live, trackingMethod, installationId);
  return !instance || isAbout(instance, live);
}

function isAbout(instance: AppInstanceValue, object: KubernetesObject): boolean {
  const { group, kind } = gvkOf(object);
  const namespace = namespaceOf(object);
  return (
    // Cluster-wide objects have the namespace of the application in the annotation.
    (namespace === '' || namespace === instance.namespace) &&
    nameOf(object) === instance.name &&
    group === instance.group &&
    kind === instance.kind
  );
}

/** What events say about an object. */
export interface ObjectIdentity extends ResourceKey {
  uid: string;
}

export const identityOf = (object: KubernetesObject): ObjectIdentity => ({
  ...resourceKeyOf(object),
  uid: object.metadata?.uid ?? '',
});

/** True when the object is the application itself, which then manages itself. */
export const isApplicationItself = (
  { metadata }: Pick<Application, 'metadata'>,
  { group, kind, namespace, name, uid }: ObjectIdentity,
): boolean =>
  uid === (metadata.uid ?? '') &&
  name === metadata.name &&
  namespace === (metadata.namespace ?? '') &&
  group === 'argoproj.io' &&
  kind === 'Application';
