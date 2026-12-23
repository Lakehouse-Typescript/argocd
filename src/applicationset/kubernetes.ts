/** Access to the objects that generators and the controller read. */
import type { Application, ApplicationSet, AppProject, ConfigMapKeyRef, SecretRef } from '../api/types.ts';
import { hasReason } from '../cluster/api-error.ts';
import type { ResourceType } from '../cluster/client.ts';
import { ArgoError, withContext, wrapError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { type KubernetesObject, labelOf, nameOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { clusterFromSecret } from '../settings/cluster-secrets.ts';
import { IN_CLUSTER_NAME, IN_CLUSTER_SERVER } from '../settings/clusters.ts';
import { configMapData, secretData } from '../settings/objects.ts';
import { SECRET_TYPE_LABEL } from '../settings/settings-store.ts';
import type { KubernetesApi } from './ports.ts';

/** How the API server serves the kinds of Argo CD. */
export const RESOURCES = {
  Application: argoResource('applications'),
  ApplicationSet: argoResource('applicationsets'),
  AppProject: argoResource('appprojects'),
  Secret: { group: '', version: 'v1', name: 'secrets', namespaced: true },
  ConfigMap: { group: '', version: 'v1', name: 'configmaps', namespaced: true },
  Event: { group: '', version: 'v1', name: 'events', namespaced: true },
} as const satisfies Record<string, ResourceType>;

function argoResource(name: string) {
  return { group: 'argoproj.io', version: 'v1alpha1', name, namespaced: true } as const;
}

/** The kinds that {@link ObjectReader} reads. */
export interface ReadableKinds {
  Secret: KubernetesObject;
  ConfigMap: KubernetesObject;
  AppProject: AppProject;
  Application: Application;
  ApplicationSet: ApplicationSet;
}

/** Reads single objects. */
export interface ObjectReader {
  /** Throws an error with the code NOT_FOUND when there is no such object. */
  get<K extends keyof ReadableKinds>(
    kind: K,
    namespace: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<ReadableKinds[K]>;
}

/**
 * Reads objects from the API server.
 *
 * @param isController Use the messages of the original controller, which reads from its cache: there a missing secret
 * is `Secret "x" not found`, while the API server calls it `secrets "x" not found`.
 */
export function objectReader(kube: KubernetesApi, isController: boolean): ObjectReader {
  return {
    async get(kind, namespace, name, signal) {
      const type = RESOURCES[kind];
      try {
        const object: KubernetesObject = await kube.get(type, name, { namespace, signal });
        return object as ReadableKinds[typeof kind];
      } catch (error) {
        if (!hasReason(error, 'NotFound')) throw error;
        const group = type.group === '' ? '' : `.${type.group}`;
        const message = isController ? `${kind}${group} ${quote(name)} not found` : error.message;
        throw new ArgoError('NOT_FOUND', message, { cause: error });
      }
    },
  };
}

/** Reads the values of secrets and config maps that ApplicationSets refer to. */
export interface ReferenceReader {
  /** The text a reference points to; `''` without a reference. */
  secret(ref: SecretRef | undefined, namespace: string): Promise<string>;
  /** The text a reference points to; `undefined` without a reference. */
  configMap(ref: ConfigMapKeyRef | undefined, namespace: string): Promise<string | undefined>;
}

/**
 * Creates a {@link ReferenceReader}.
 *
 * @param isStrict Only read secrets with the label `argocd.argoproj.io/secret-type: scm-creds`.
 */
export function referenceReader(
  reader: ObjectReader,
  isStrict: boolean,
  signal: AbortSignal | undefined,
): ReferenceReader {
  return {
    async secret(ref, namespace) {
      if (!ref) return '';
      const { secretName, key } = ref;
      const id = `${namespace}/${secretName}`;
      const secret = await withContext(
        `error fetching secret ${id}`,
        reader.get('Secret', namespace, secretName, signal),
      );
      if (isStrict && labelOf(secret, SECRET_TYPE_LABEL) !== 'scm-creds') {
        const reason = 'secret must have label "argocd.argoproj.io/secret-type"="scm-creds"';
        throw new ArgoError('PERMISSION_DENIED', `secret ${id} is not a valid SCM creds secret: ${reason}`);
      }
      const value = secretData(secret).get(key);
      if (value === undefined)
        throw new ArgoError('NOT_FOUND', `key ${quote(key)} in secret ${id} not found`);
      return value;
    },
    async configMap(ref, namespace) {
      if (!ref) return undefined;
      const configMap = await reader.get('ConfigMap', namespace, ref.configMapName, signal);
      const value = configMapData(configMap).get(ref.key);
      if (value === undefined)
        throw new ArgoError('NOT_FOUND', `key ${ref.key} not found in ConfigMap ${nameOf(configMap)}`);
      return value;
    },
  };
}

/** Name and URL of a cluster. */
export interface ClusterName {
  name: string;
  server: string;
}

/** Names of all clusters. The one that Argo CD runs in comes last when it has no secret. */
export function listClusterNames(secrets: readonly KubernetesObject[], logger: Logger): ClusterName[] {
  const clusters = secrets.map((secret): ClusterName => {
    try {
      const { name = '', server } = clusterFromSecret(secret, logger);
      return { name, server };
    } catch (error) {
      // Leaving the cluster out would look as if it had been removed, and with it its Applications.
      throw wrapError(`error listing clusters: secret ${nameOf(secret)} is not a valid cluster`, error);
    }
  });
  if (!clusters.some(({ server }) => server === IN_CLUSTER_SERVER))
    clusters.push({ name: IN_CLUSTER_NAME, server: IN_CLUSTER_SERVER });
  return clusters;
}
