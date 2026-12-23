/** Short names of kinds, as kubectl knows them. They label the boxes of the tree. */
const SHORT_NAMES: Readonly<Record<string, string>> = {
  Application: 'app',
  ApplicationSet: 'appset',
  AppProject: 'proj',
  ClusterRole: 'crole',
  ClusterRoleBinding: 'crb',
  ConfigMap: 'cm',
  ControllerRevision: 'rev',
  CronJob: 'cj',
  CustomResourceDefinition: 'crd',
  DaemonSet: 'ds',
  Deployment: 'deploy',
  Endpoints: 'ep',
  EndpointSlice: 'eps',
  HorizontalPodAutoscaler: 'hpa',
  Ingress: 'ing',
  Job: 'job',
  LimitRange: 'limits',
  MutatingWebhookConfiguration: 'mwc',
  Namespace: 'ns',
  NetworkPolicy: 'netpol',
  PersistentVolume: 'pv',
  PersistentVolumeClaim: 'pvc',
  Pod: 'pod',
  PodDisruptionBudget: 'pdb',
  PriorityClass: 'pc',
  ReplicaSet: 'rs',
  ResourceQuota: 'quota',
  Role: 'role',
  RoleBinding: 'rb',
  Rollout: 'ro',
  Secret: 'secret',
  Service: 'svc',
  ServiceAccount: 'sa',
  StatefulSet: 'sts',
  StorageClass: 'sc',
  ValidatingWebhookConfiguration: 'vwc',
};

/** The short name of a kind. Kinds without one are shortened to their capital letters when they are long. */
export function shortKind(kind: string): string {
  if (Object.hasOwn(SHORT_NAMES, kind)) return SHORT_NAMES[kind] ?? kind;
  const capitals = kind.replace(/[^A-Z]/g, '');
  return (kind.length > 8 && capitals.length > 1 ? capitals : kind.slice(0, 8)).toLowerCase();
}

/** Kinds whose logs the server can collect from their pods. */
const WITH_LOGS: ReadonlySet<string> = new Set([
  'Pod',
  'Deployment',
  'ReplicaSet',
  'StatefulSet',
  'DaemonSet',
  'Job',
  'Rollout',
]);
export const hasLogs = (kind: string): boolean => WITH_LOGS.has(kind);
