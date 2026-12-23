/** The live state of a {@link SimulatedCluster} as the controller sees it. The oracle has the same in Go. */
import type { Application, ResourceNode } from '../../src/api/types.ts';
import { instanceName } from '../../src/application/index.ts';
import type { ControllerSettings, LiveCluster } from '../../src/controller/ports.ts';
import { ArgoError } from '../../src/errors.ts';
import { getString, withoutEmpty } from '../../src/json/index.ts';
import {
  gvkOf,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  parseApiVersion,
  resourceKeyOf,
} from '../../src/kube/types.ts';
import { getAppName } from '../../src/tracking/index.ts';
import type { SimulatedCluster } from '../sync/simulated-cluster.ts';
import { SIMULATED } from './application-generator.ts';
import { NAMESPACE } from './fake-world.ts';

/** What the simulated cluster offers. */
export const API_VERSIONS = [
  'apps/v1/Deployment',
  'batch/v1/Job',
  'rbac.authorization.k8s.io/v1/ClusterRole',
  'v1/ConfigMap',
  'v1/Namespace',
  'v1/Pod',
  'v1/Service',
];

export interface SimulatedLiveOptions {
  cluster: SimulatedCluster;
  settings: ControllerSettings;
  /** Text of the failure that all requests for live objects end with at the moment. */
  failure: () => string;
  /** Called with the user that writes to the cluster. */
  onUser: (user: string) => void;
}

const ownersOf = (object: KubernetesObject) => object.metadata?.ownerReferences ?? [];

export function simulatedLive({ cluster, settings, failure, onUser }: SimulatedLiveOptions): LiveCluster {
  const trackedBy = (object: KubernetesObject): string =>
    getAppName(
      object,
      settings.getAppInstanceLabelKey(),
      settings.getTrackingMethod(),
      settings.getInstallationId(),
    );
  const nodeOf = (object: KubernetesObject): ResourceNode => {
    const { group, version, kind } = gvkOf(object);
    const namespace = namespaceOf(object);
    const image = getString(object.spec, 'image');
    return withoutEmpty<ResourceNode>({
      uid: object.metadata?.uid,
      name: nameOf(object),
      group,
      version,
      kind,
      namespace,
      resourceVersion: object.metadata?.resourceVersion,
      parentRefs: ownersOf(object).map((owner) => ({
        ...parseApiVersion(owner.apiVersion),
        kind: owner.kind,
        name: owner.name,
        uid: owner.uid,
        namespace,
      })),
      health: healthOf(object),
      images: image ? [image] : undefined,
    });
  };
  const healthOf = (object: KubernetesObject): ResourceNode['health'] => {
    try {
      return cluster.health(object) as ResourceNode['health'];
    } catch {
      return undefined;
    }
  };
  return {
    server: SIMULATED,
    kubeVersion: '1.37',
    apiVersions: API_VERSIONS,
    types: undefined,
    isNamespaced: cluster.isNamespaced,
    getManagedLiveObjects: async (application: Application, targets) => {
      if (failure()) throw new ArgoError('INTERNAL', failure());
      const instance = instanceName(application, NAMESPACE);
      const wanted = new Set(targets.map((target) => keyText(resourceKeyOf(target))));
      return new Map(
        [...cluster.live].filter(
          ([key, object]) =>
            wanted.has(key) || (ownersOf(object).length === 0 && trackedBy(object) === instance),
        ),
      );
    },
    getNamespaceTopLevelResources: (namespace) =>
      new Map(
        [...cluster.live]
          .filter(([, object]) => namespaceOf(object) === namespace && ownersOf(object).length === 0)
          .map(([key, object]) => [key, nodeOf(object)]),
      ),
    iterateHierarchy: (keys, visit) => {
      const { live } = cluster;
      const seen = new Set<string>();
      const walk = (key: string, inherited: string): void => {
        const object = live.get(key);
        if (!object || seen.has(key)) return;
        seen.add(key);
        const instance = trackedBy(object) || inherited;
        if (!visit(nodeOf(object), instance)) return;
        for (const [child, candidate] of live)
          if (ownersOf(candidate).some(({ uid }) => uid === object.metadata?.uid)) walk(child, instance);
      };
      for (const key of keys) walk(keyText(key), '');
    },
    getHosts: () => [],
    operations: (_application, user = '') => {
      onUser(user);
      return Object.assign(cluster, { dryRunApply: async () => ({}) as never });
    },
  };
}
