/** The built-in kinds the fake API server starts with. */

/** How the fake server serves a kind. */
export interface FakeResource {
  group: string;
  version: string;
  /** Plural name. */
  name: string;
  kind: string;
  namespaced: boolean;
  /** The kind has a status subresource, so that other writes leave the status alone. */
  hasStatus?: boolean;
  /** All verbs by default. */
  verbs?: string[];
}

const namespaced = (apiVersion: string, name: string, kind: string, hasStatus = false): FakeResource => ({
  ...split(apiVersion),
  name,
  kind,
  namespaced: true,
  hasStatus,
});

const clusterWide = (apiVersion: string, name: string, kind: string, hasStatus = false): FakeResource => ({
  ...namespaced(apiVersion, name, kind, hasStatus),
  namespaced: false,
});

function split(apiVersion: string): { group: string; version: string } {
  const [first = '', second] = apiVersion.split('/');
  return second === undefined ? { group: '', version: first } : { group: first, version: second };
}

/** Common kinds of the core API groups. */
export const BUILT_IN_RESOURCES: readonly FakeResource[] = [
  namespaced('v1', 'configmaps', 'ConfigMap'),
  namespaced('v1', 'endpoints', 'Endpoints'),
  namespaced('v1', 'events', 'Event'),
  clusterWide('v1', 'namespaces', 'Namespace', true),
  clusterWide('v1', 'nodes', 'Node', true),
  namespaced('v1', 'persistentvolumeclaims', 'PersistentVolumeClaim', true),
  clusterWide('v1', 'persistentvolumes', 'PersistentVolume', true),
  namespaced('v1', 'pods', 'Pod', true),
  namespaced('v1', 'secrets', 'Secret'),
  namespaced('v1', 'serviceaccounts', 'ServiceAccount'),
  namespaced('v1', 'services', 'Service', true),
  clusterWide('apiextensions.k8s.io/v1', 'customresourcedefinitions', 'CustomResourceDefinition', true),
  clusterWide('apiregistration.k8s.io/v1', 'apiservices', 'APIService', true),
  namespaced('apps/v1', 'daemonsets', 'DaemonSet', true),
  namespaced('apps/v1', 'deployments', 'Deployment', true),
  namespaced('apps/v1', 'replicasets', 'ReplicaSet', true),
  namespaced('apps/v1', 'statefulsets', 'StatefulSet', true),
  namespaced('batch/v1', 'cronjobs', 'CronJob', true),
  namespaced('batch/v1', 'jobs', 'Job', true),
  namespaced('discovery.k8s.io/v1', 'endpointslices', 'EndpointSlice'),
  namespaced('networking.k8s.io/v1', 'ingresses', 'Ingress', true),
  namespaced('networking.k8s.io/v1', 'networkpolicies', 'NetworkPolicy'),
  clusterWide('rbac.authorization.k8s.io/v1', 'clusterrolebindings', 'ClusterRoleBinding'),
  clusterWide('rbac.authorization.k8s.io/v1', 'clusterroles', 'ClusterRole'),
  namespaced('rbac.authorization.k8s.io/v1', 'rolebindings', 'RoleBinding'),
  namespaced('rbac.authorization.k8s.io/v1', 'roles', 'Role'),
];
