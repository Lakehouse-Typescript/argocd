/**
 * Defaults the API server fills in, keyed by Go struct name. Ported from `pkg/apis/*\/v1/defaults.go` in Kubernetes
 * 1.37. Each function gets the JSON of one struct and changes it in place; nested structs are visited separately.
 */
import { cloneJson, isObject, type JsonObject, own } from '../json/index.ts';
import { canonicalQuantity } from './quantity.ts';

type Defaulter = (object: JsonObject) => void;

const isUnset = (value: unknown): boolean => value === undefined || value === null;
const isZero = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === '' ||
  value === 0 ||
  value === false ||
  (Array.isArray(value) && value.length === 0) ||
  (isObject(value) && Object.keys(value).length === 0);

/** For pointer fields: sets the value when the field is missing. */
function setMissing(object: JsonObject, key: string, value: unknown): void {
  if (isUnset(own(object, key))) object[key] = value;
}

/** For value fields: sets the value when the field holds Go's zero value. */
function setZero(object: JsonObject, key: string, value: unknown): void {
  if (isZero(own(object, key))) object[key] = value;
}

/** Runs `fill` on a nested struct that Go always has; the result is stored only when it is not empty. */
function within(object: JsonObject, key: string, fill: (nested: JsonObject) => void): void {
  const existing = own(object, key);
  const nested = isObject(existing) ? existing : {};
  fill(nested);
  if (nested !== existing && Object.keys(nested).length > 0) object[key] = nested;
}

const objects = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isObject) : []);

/** Tag of an image reference as the kubelet sees it: `latest` without tag and digest, `''` when it is not valid. */
function imageTag(image: unknown): string {
  if (typeof image !== 'string') return '';
  const match =
    /^(?:(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\])(?::\d+)?\/)?[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*)*(?::(\w[\w.-]{0,127}))?(@[a-zA-Z][a-zA-Z0-9]*(?:[-_+.][a-zA-Z][a-zA-Z0-9]*)*:[0-9a-fA-F]{32,})?$/.exec(
      image,
    );
  if (!match) return '';
  return match[1] ?? (match[2] === undefined ? 'latest' : '');
}

const pullPolicy = (image: unknown): string => (imageTag(image) === 'latest' ? 'Always' : 'IfNotPresent');

const container: Defaulter = (c) => {
  setZero(c, 'imagePullPolicy', pullPolicy(own(c, 'image')));
  setZero(c, 'terminationMessagePath', '/dev/termination-log');
  setZero(c, 'terminationMessagePolicy', 'File');
};

const podSpec: Defaulter = (spec) => {
  if (isZero(own(spec, 'serviceAccountName')) && !isZero(own(spec, 'serviceAccount'))) {
    spec.serviceAccountName = spec.serviceAccount;
  }
  if (!isZero(own(spec, 'serviceAccountName'))) spec.serviceAccount = spec.serviceAccountName;
  setZero(spec, 'dnsPolicy', 'ClusterFirst');
  setZero(spec, 'restartPolicy', 'Always');
  setMissing(spec, 'securityContext', {});
  setMissing(spec, 'terminationGracePeriodSeconds', 30);
  setZero(spec, 'schedulerName', 'default-scheduler');
};

const pod: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    const grace = own(spec, 'terminationGracePeriodSeconds');
    if (typeof grace === 'number' && grace < 0) spec.terminationGracePeriodSeconds = 1;
    for (const c of [...objects(spec.containers), ...objects(spec.initContainers)]) {
      if (own(spec, 'hostNetwork') === true) {
        for (const port of objects(c.ports))
          if (!isZero(port.containerPort)) setZero(port, 'hostPort', port.containerPort);
      }
      const limits = own(own(c, 'resources'), 'limits');
      if (!isObject(limits)) continue;
      const resources = c.resources as JsonObject;
      const requests = isObject(own(resources, 'requests')) ? (resources.requests as JsonObject) : {};
      for (const key of Object.keys(limits)) {
        if (!Object.hasOwn(requests, key)) requests[key] = canonicalQuantity(String(limits[key]));
      }
      if (Object.keys(requests).length > 0) resources.requests = requests;
    }
    setMissing(spec, 'enableServiceLinks', true);
  });
};

const podStatus: Defaulter = (status) => {
  const ip = own(status, 'podIP');
  const ips = objects(own(status, 'podIPs'));
  if (isZero(ip)) {
    if (ips.length > 0) status.podIP = ips[0]!.ip;
  } else if (ips[0]?.ip !== ip) status.podIPs = [{ ip }];
};

const service: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setZero(spec, 'sessionAffinity', 'None');
    if (spec.sessionAffinity === 'None') delete spec.sessionAffinityConfig;
    else if (spec.sessionAffinity === 'ClientIP') {
      if (isUnset(own(own(own(spec, 'sessionAffinityConfig'), 'clientIP'), 'timeoutSeconds'))) {
        spec.sessionAffinityConfig = { clientIP: { timeoutSeconds: 10800 } };
      }
    }
    setZero(spec, 'type', 'ClusterIP');
    for (const port of objects(spec.ports)) {
      setZero(port, 'protocol', 'TCP');
      if (isZero(own(port, 'targetPort'))) port.targetPort = port.port;
    }
    const type = spec.type;
    const external = type === 'LoadBalancer' || type === 'NodePort';
    if (external || (type === 'ClusterIP' && !isZero(own(spec, 'externalIPs')))) {
      setZero(spec, 'externalTrafficPolicy', 'Cluster');
    }
    if (external || type === 'ClusterIP') setMissing(spec, 'internalTrafficPolicy', 'Cluster');
    if (type === 'LoadBalancer') {
      setMissing(spec, 'allocateLoadBalancerNodePorts', true);
      for (const ingress of objects(own(own(own(object, 'status'), 'loadBalancer'), 'ingress'))) {
        if (!isZero(own(ingress, 'ip'))) setMissing(ingress, 'ipMode', 'VIP');
      }
    }
  });
};

const replicationController: Defaulter = (object) => {
  const template = own(own(object, 'spec'), 'template');
  const labels = own(own(template, 'metadata'), 'labels');
  if (isObject(labels) && Object.keys(labels).length > 0) {
    within(object, 'spec', (spec) => setZero(spec, 'selector', cloneJson(labels)));
    within(object, 'metadata', (metadata) => setZero(metadata, 'labels', cloneJson(labels)));
  }
  within(object, 'spec', (spec) => {
    setMissing(spec, 'replicas', 1);
  });
};

const VOLUME_SOURCES = new Set(['name']);
const volume: Defaulter = (v) => {
  if (Object.keys(v).every((key) => VOLUME_SOURCES.has(key) || isUnset(v[key]))) v.emptyDir = {};
  const image = own(v, 'image');
  if (isObject(image)) setZero(image, 'pullPolicy', pullPolicy(own(image, 'reference')));
};

const mode420: Defaulter = (source) => setMissing(source, 'defaultMode', 420);

const deployment: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setMissing(spec, 'replicas', 1);
    within(spec, 'strategy', (strategy) => {
      setZero(strategy, 'type', 'RollingUpdate');
      if (strategy.type !== 'RollingUpdate') return;
      within(strategy, 'rollingUpdate', (rolling) => {
        setMissing(rolling, 'maxUnavailable', '25%');
        setMissing(rolling, 'maxSurge', '25%');
      });
    });
    setMissing(spec, 'revisionHistoryLimit', 10);
    setMissing(spec, 'progressDeadlineSeconds', 600);
  });
};

const daemonSet: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    within(spec, 'updateStrategy', (strategy) => {
      setZero(strategy, 'type', 'RollingUpdate');
      if (strategy.type !== 'RollingUpdate') return;
      within(strategy, 'rollingUpdate', (rolling) => {
        setMissing(rolling, 'maxUnavailable', 1);
        setMissing(rolling, 'maxSurge', 0);
      });
    });
    setMissing(spec, 'revisionHistoryLimit', 10);
  });
};

const statefulSet: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setZero(spec, 'podManagementPolicy', 'OrderedReady');
    within(spec, 'updateStrategy', (strategy) => {
      if (isZero(own(strategy, 'type'))) {
        strategy.type = 'RollingUpdate';
        setMissing(strategy, 'rollingUpdate', {});
      }
      const rolling = own(strategy, 'rollingUpdate');
      if (strategy.type === 'RollingUpdate' && isObject(rolling)) {
        setMissing(rolling, 'partition', 0);
        setMissing(rolling, 'maxUnavailable', 1);
      }
    });
    within(spec, 'persistentVolumeClaimRetentionPolicy', (policy) => {
      setZero(policy, 'whenDeleted', 'Retain');
      setZero(policy, 'whenScaled', 'Retain');
    });
    setMissing(spec, 'replicas', 1);
    setMissing(spec, 'revisionHistoryLimit', 10);
  });
};

/** Before v1, workloads took their selector and labels from the pod template. */
const labelsFromTemplate: Defaulter = (object) => {
  const labels = own(own(own(own(object, 'spec'), 'template'), 'metadata'), 'labels');
  if (!isObject(labels) || Object.keys(labels).length === 0) return;
  setMissing(object.spec as JsonObject, 'selector', { matchLabels: cloneJson(labels) });
  within(object, 'metadata', (metadata) => setZero(metadata, 'labels', cloneJson(labels)));
};

const MAX_INT32 = 2147483647;

const deploymentV1beta1: Defaulter = (object) => {
  labelsFromTemplate(object);
  within(object, 'spec', (spec) => setMissing(spec, 'revisionHistoryLimit', 2));
  deployment(object);
};

const deploymentExtensions: Defaulter = (object) => {
  labelsFromTemplate(object);
  within(object, 'spec', (spec) => {
    setMissing(spec, 'progressDeadlineSeconds', MAX_INT32);
    setMissing(spec, 'revisionHistoryLimit', MAX_INT32);
    within(spec, 'strategy', (strategy) => {
      setZero(strategy, 'type', 'RollingUpdate');
      if (strategy.type !== 'RollingUpdate' && isUnset(own(strategy, 'rollingUpdate'))) return;
      within(strategy, 'rollingUpdate', (rolling) => {
        setMissing(rolling, 'maxUnavailable', 1);
        setMissing(rolling, 'maxSurge', 1);
      });
    });
  });
  deployment(object);
};

const onDelete: Defaulter = (object) => {
  within(object, 'spec', (spec) =>
    within(spec, 'updateStrategy', (strategy) => setZero(strategy, 'type', 'OnDelete')),
  );
};

const replicaSet: Defaulter = (object) => {
  within(object, 'spec', (spec) => setMissing(spec, 'replicas', 1));
};

const job: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    if (isUnset(own(spec, 'completions')) && isUnset(own(spec, 'parallelism'))) spec.completions = 1;
    setMissing(spec, 'parallelism', 1);
    setMissing(spec, 'backoffLimit', isUnset(own(spec, 'backoffLimitPerIndex')) ? 6 : MAX_INT32);
    setMissing(spec, 'completionMode', 'NonIndexed');
    setMissing(spec, 'suspend', false);
    setMissing(
      spec,
      'podReplacementPolicy',
      isUnset(own(spec, 'podFailurePolicy')) ? 'TerminatingOrFailed' : 'Failed',
    );
    setMissing(spec, 'manualSelector', false);
  });
  const labels = own(own(own(own(object, 'spec'), 'template'), 'metadata'), 'labels');
  if (isObject(labels) && Object.keys(labels).length > 0) {
    within(object, 'metadata', (metadata) => setZero(metadata, 'labels', cloneJson(labels)));
  }
};

const cronJob: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setZero(spec, 'concurrencyPolicy', 'Allow');
    setMissing(spec, 'suspend', false);
    setMissing(spec, 'successfulJobsHistoryLimit', 3);
    setMissing(spec, 'failedJobsHistoryLimit', 1);
  });
};

const hpaV1: Defaulter = (object) => {
  within(object, 'spec', (spec) => setMissing(spec, 'minReplicas', 1));
};

const SCALE_UP = {
  stabilizationWindowSeconds: 0,
  selectPolicy: 'Max',
  policies: [
    { type: 'Pods', value: 4, periodSeconds: 15 },
    { type: 'Percent', value: 100, periodSeconds: 15 },
  ],
};
const SCALE_DOWN = { selectPolicy: 'Max', policies: [{ type: 'Percent', value: 100, periodSeconds: 15 }] };

function scalingRules(existing: unknown, defaults: JsonObject): JsonObject {
  const result = cloneJson(defaults);
  if (isObject(existing)) {
    for (const key of Object.keys(existing)) if (!isUnset(existing[key])) result[key] = existing[key];
  }
  return result;
}

const hpaV2: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setMissing(spec, 'minReplicas', 1);
    if (isZero(own(spec, 'metrics'))) {
      const target = { type: 'Utilization', averageUtilization: 80 };
      spec.metrics = [{ type: 'Resource', resource: { name: 'cpu', target } }];
    }
    const behavior = own(spec, 'behavior');
    if (isObject(behavior)) {
      behavior.scaleUp = scalingRules(own(behavior, 'scaleUp'), SCALE_UP);
      behavior.scaleDown = scalingRules(own(behavior, 'scaleDown'), SCALE_DOWN);
    }
  });
};

const roleRef: Defaulter = (binding) => {
  within(binding, 'roleRef', (ref) => setZero(ref, 'apiGroup', 'rbac.authorization.k8s.io'));
};

const subject: Defaulter = (s) => {
  if (s.kind === 'User' || s.kind === 'Group') setZero(s, 'apiGroup', 'rbac.authorization.k8s.io');
};

const selectors: Defaulter = (o) => {
  setMissing(o, 'matchPolicy', 'Equivalent');
  setMissing(o, 'namespaceSelector', {});
  setMissing(o, 'objectSelector', {});
};

const webhook: Defaulter = (w) => {
  setMissing(w, 'failurePolicy', 'Fail');
  selectors(w);
  setMissing(w, 'timeoutSeconds', 10);
};

const webhookV1beta1: Defaulter = (w) => {
  setMissing(w, 'failurePolicy', 'Ignore');
  setMissing(w, 'matchPolicy', 'Exact');
  setMissing(w, 'sideEffects', 'Unknown');
  setMissing(w, 'timeoutSeconds', 30);
  setZero(w, 'admissionReviewVersions', ['v1beta1']);
  selectors(w);
};

const reinvocation: Defaulter = (w) => setMissing(w, 'reinvocationPolicy', 'Never');

const failurePolicy: Defaulter = (spec) => setMissing(spec, 'failurePolicy', 'Fail');

const storageClass: Defaulter = (object) => {
  setMissing(object, 'reclaimPolicy', 'Delete');
  setMissing(object, 'volumeBindingMode', 'Immediate');
};

const csiDriver: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    setMissing(spec, 'attachRequired', true);
    setMissing(spec, 'podInfoOnMount', false);
    setMissing(spec, 'storageCapacity', false);
    setMissing(spec, 'fsGroupPolicy', 'ReadWriteOnceWithFSType');
    setZero(spec, 'volumeLifecycleModes', ['Persistent']);
    setMissing(spec, 'requiresRepublish', false);
    setMissing(spec, 'seLinuxMount', false);
    setMissing(spec, 'preventPodSchedulingIfMissing', false);
  });
};

const networkPolicy: Defaulter = (object) => {
  within(object, 'spec', (spec) => {
    if (isZero(own(spec, 'policyTypes'))) {
      spec.policyTypes = isZero(own(spec, 'egress')) ? ['Ingress'] : ['Ingress', 'Egress'];
    }
  });
};

const ingressClass: Defaulter = (object) => {
  const parameters = own(own(object, 'spec'), 'parameters');
  if (isObject(parameters)) setMissing(parameters, 'scope', 'Cluster');
};

const limitRangeItem: Defaulter = (item) => {
  if (item.type !== 'Container') return;
  const copyMissing = (from: unknown, key: string): void => {
    within(item, key, (to) => {
      if (isObject(from))
        for (const name of Object.keys(from)) setMissing(to, name, canonicalQuantity(String(from[name])));
    });
  };
  copyMissing(own(item, 'max'), 'default');
  copyMissing(own(item, 'default'), 'defaultRequest');
  copyMissing(own(item, 'min'), 'defaultRequest');
};

const deviceRequest: Defaulter = (request) => {
  setZero(request, 'allocationMode', 'ExactCount');
  if (request.allocationMode === 'ExactCount') setZero(request, 'count', 1);
};

const podGroup: Defaulter = (object) => {
  within(object, 'spec', (spec) => setMissing(spec, 'disruptionMode', { single: {} }));
};

const pathType: Defaulter = (path) => setMissing(path, 'pathType', 'ImplementationSpecific');

const protocolTcp: Defaulter = (port) => setZero(port, 'protocol', 'TCP');

const rbd: Defaulter = (source) => {
  setZero(source, 'pool', 'rbd');
  setZero(source, 'user', 'admin');
  setZero(source, 'keyring', '/etc/ceph/keyring');
};

const scaleIo: Defaulter = (source) => {
  setZero(source, 'storageMode', 'ThinProvisioned');
  setZero(source, 'fsType', 'xfs');
};

const iscsi: Defaulter = (source) => setZero(source, 'iscsiInterface', 'default');

const table = new Map<string, Defaulter>([
  ['core/v1.Container', container],
  ['core/v1.EphemeralContainer', container],
  ['core/v1.ContainerPort', protocolTcp],
  ['core/v1.PodSpec', podSpec],
  ['core/v1.Pod', pod],
  ['core/v1.PodStatus', podStatus],
  ['core/v1.Service', service],
  ['core/v1.ReplicationController', replicationController],
  ['core/v1.Volume', volume],
  [
    'core/v1.Probe',
    (probe) => {
      setZero(probe, 'timeoutSeconds', 1);
      setZero(probe, 'periodSeconds', 10);
      setZero(probe, 'successThreshold', 1);
      setZero(probe, 'failureThreshold', 3);
    },
  ],
  [
    'core/v1.HTTPGetAction',
    (action) => {
      setZero(action, 'path', '/');
      setZero(action, 'scheme', 'HTTP');
    },
  ],
  ['core/v1.FileKeySelector', (selector) => setMissing(selector, 'optional', false)],
  ['core/v1.GRPCAction', (action) => setMissing(action, 'service', '')],
  ['core/v1.SecretVolumeSource', mode420],
  ['core/v1.ConfigMapVolumeSource', mode420],
  ['core/v1.DownwardAPIVolumeSource', mode420],
  ['core/v1.ProjectedVolumeSource', mode420],
  ['core/v1.ServiceAccountTokenProjection', (source) => setMissing(source, 'expirationSeconds', 3600)],
  ['core/v1.HostPathVolumeSource', (source) => setMissing(source, 'type', '')],
  [
    'core/v1.AzureDiskVolumeSource',
    (source) => {
      setMissing(source, 'cachingMode', 'ReadWrite');
      setMissing(source, 'kind', 'Shared');
      setMissing(source, 'fsType', 'ext4');
      setMissing(source, 'readOnly', false);
    },
  ],
  ['core/v1.ISCSIVolumeSource', iscsi],
  ['core/v1.ISCSIPersistentVolumeSource', iscsi],
  ['core/v1.RBDVolumeSource', rbd],
  ['core/v1.RBDPersistentVolumeSource', rbd],
  ['core/v1.ScaleIOVolumeSource', scaleIo],
  ['core/v1.ScaleIOPersistentVolumeSource', scaleIo],
  ['core/v1.ObjectFieldSelector', (selector) => setZero(selector, 'apiVersion', 'v1')],
  ['core/v1.Secret', (secret) => setZero(secret, 'type', 'Opaque')],
  [
    'core/v1.PersistentVolume',
    (volumeObject) => {
      within(volumeObject, 'status', (status) => setZero(status, 'phase', 'Pending'));
      within(volumeObject, 'spec', (spec) => {
        setZero(spec, 'persistentVolumeReclaimPolicy', 'Retain');
        setMissing(spec, 'volumeMode', 'Filesystem');
      });
    },
  ],
  [
    'core/v1.PersistentVolumeClaim',
    (claim) => {
      within(claim, 'status', (status) => setZero(status, 'phase', 'Pending'));
      within(claim, 'spec', (spec) => setMissing(spec, 'volumeMode', 'Filesystem'));
    },
  ],
  ['core/v1.PersistentVolumeClaimSpec', (spec) => setMissing(spec, 'volumeMode', 'Filesystem')],
  ['core/v1.EndpointPort', protocolTcp],
  [
    'core/v1.Namespace',
    (namespace) => {
      const name = own(own(namespace, 'metadata'), 'name');
      if (typeof name === 'string' && name !== '') {
        within(namespace.metadata as JsonObject, 'labels', (labels) => {
          labels['kubernetes.io/metadata.name'] = name;
        });
      }
      within(namespace, 'status', (status) => setZero(status, 'phase', 'Active'));
    },
  ],
  [
    'core/v1.NodeStatus',
    (status) => {
      if (isUnset(own(status, 'allocatable')) && isObject(own(status, 'capacity'))) {
        status.allocatable = cloneJson(status.capacity);
      }
    },
  ],
  ['core/v1.LimitRangeItem', limitRangeItem],
  ['apps/v1.Deployment', deployment],
  ['apps/v1.DaemonSet', daemonSet],
  ['apps/v1.StatefulSet', statefulSet],
  ['apps/v1.ReplicaSet', replicaSet],
  ['batch/v1.Job', job],
  ['batch/v1.CronJob', cronJob],
  ['batch/v1beta1.CronJob', cronJob],
  ['batch/v1.PodFailurePolicyOnPodConditionsPattern', (pattern) => setZero(pattern, 'status', 'True')],
  ['autoscaling/v1.HorizontalPodAutoscaler', hpaV1],
  ['autoscaling/v2.HorizontalPodAutoscaler', hpaV2],
  ['networking/v1.NetworkPolicy', networkPolicy],
  ['networking/v1.NetworkPolicyPort', (port) => setMissing(port, 'protocol', 'TCP')],
  ['networking/v1.IngressClass', ingressClass],
  ['rbac/v1.RoleBinding', roleRef],
  ['rbac/v1.ClusterRoleBinding', roleRef],
  ['rbac/v1.Subject', subject],
  ['storage/v1.StorageClass', storageClass],
  ['storage/v1.CSIDriver', csiDriver],
  [
    'discovery/v1.EndpointPort',
    (port) => {
      setMissing(port, 'name', '');
      setMissing(port, 'protocol', 'TCP');
    },
  ],
  ['scheduling/v1.PriorityClass', (object) => setMissing(object, 'preemptionPolicy', 'PreemptLowerPriority')],
]);

/** Registers the same defaults for several versions of a group. */
function register(
  group: string,
  versions: readonly string[],
  defaulters: Readonly<Record<string, Defaulter>>,
): void {
  for (const version of versions) {
    for (const [name, defaulter] of Object.entries(defaulters))
      table.set(`${group}/${version}.${name}`, defaulter);
  }
}

register('apps', ['v1beta2'], {
  Deployment: deployment,
  DaemonSet: daemonSet,
  StatefulSet: statefulSet,
  ReplicaSet: replicaSet,
});
register('apps', ['v1beta1'], {
  Deployment: deploymentV1beta1,
  StatefulSet: (object) => {
    labelsFromTemplate(object);
    onDelete(object);
    statefulSet(object);
  },
});
register('extensions', ['v1beta1'], {
  Deployment: deploymentExtensions,
  DaemonSet: (object) => {
    labelsFromTemplate(object);
    onDelete(object);
    daemonSet(object);
  },
  ReplicaSet: (object) => {
    labelsFromTemplate(object);
    replicaSet(object);
  },
  NetworkPolicy: networkPolicy,
  HTTPIngressPath: pathType,
});
register('networking', ['v1beta1'], { HTTPIngressPath: pathType });
register('admissionregistration', ['v1', 'v1beta1', 'v1alpha1'], {
  RuleWithOperations: (rule) => setMissing(rule, 'scope', '*'),
  NamedRuleWithOperations: (rule) => setMissing(rule, 'scope', '*'),
  ServiceReference: (reference) => setMissing(reference, 'port', 443),
  ValidatingAdmissionPolicySpec: failurePolicy,
  MutatingAdmissionPolicySpec: failurePolicy,
  MatchResources: selectors,
});
register('admissionregistration', ['v1alpha1'], {
  ParamRef: (ref) => setMissing(ref, 'parameterNotFoundAction', 'Deny'),
});
register('admissionregistration', ['v1'], {
  ValidatingWebhook: webhook,
  MutatingWebhook: (w) => {
    webhook(w);
    reinvocation(w);
  },
});
register('admissionregistration', ['v1beta1'], {
  ValidatingWebhook: webhookV1beta1,
  MutatingWebhook: (w) => {
    webhookV1beta1(w);
    reinvocation(w);
  },
});
register('rbac', ['v1beta1', 'v1alpha1'], { RoleBinding: roleRef, ClusterRoleBinding: roleRef });
register('rbac', ['v1beta1'], { Subject: subject });
register('rbac', ['v1alpha1'], {
  Subject: (s) => {
    if (s.kind === 'ServiceAccount') setZero(s, 'apiVersion', 'v1');
    if (s.kind === 'User' || s.kind === 'Group')
      setZero(s, 'apiVersion', 'rbac.authorization.k8s.io/v1alpha1');
  },
});
register('storage', ['v1beta1'], { StorageClass: storageClass, CSIDriver: csiDriver });
register('scheduling', ['v1beta1', 'v1alpha3'], { PodGroup: podGroup, CompositePodGroup: podGroup });
register('scheduling', ['v1beta1'], {
  PriorityClass: (object) => setMissing(object, 'preemptionPolicy', 'PreemptLowerPriority'),
});
register('discovery', ['v1beta1'], {
  EndpointPort: (port) => {
    setMissing(port, 'name', '');
    setMissing(port, 'protocol', 'TCP');
  },
});
register('resource', ['v1', 'v1beta2'], {
  ExactDeviceRequest: deviceRequest,
  DeviceSubRequest: deviceRequest,
});
register('authentication', ['v1'], {
  TokenRequestSpec: (spec) => setMissing(spec, 'expirationSeconds', 3600),
});
register('certificates', ['v1', 'v1beta1'], {
  PodCertificateRequestSpec: (spec) => setMissing(spec, 'maxExpirationSeconds', 86400),
});
register('certificates', ['v1beta1'], {
  CertificateSigningRequestSpec: (spec) => {
    setMissing(spec, 'usages', ['digital signature', 'key encipherment']);
    setMissing(spec, 'signerName', 'kubernetes.io/legacy-unknown');
  },
  CertificateSigningRequestCondition: (condition) => setZero(condition, 'status', 'True'),
});

const FLOW_CONTROL: Readonly<Record<string, Defaulter>> = {
  FlowSchemaSpec: (spec) => setZero(spec, 'matchingPrecedence', 1000),
  ExemptPriorityLevelConfiguration: (config) => {
    setMissing(config, 'nominalConcurrencyShares', 0);
    setMissing(config, 'lendablePercent', 0);
  },
  QueuingConfiguration: (config) => {
    setZero(config, 'handSize', 8);
    setZero(config, 'queues', 64);
    setZero(config, 'queueLengthLimit', 50);
  },
};
const KEEP_ZERO_SHARES = 'flowcontrol.k8s.io/v1beta3-preserve-zero-concurrency-shares';

register('flowcontrol', ['v1', 'v1beta1', 'v1beta2', 'v1beta3'], {
  ...FLOW_CONTROL,
  LimitedPriorityLevelConfiguration: (config) => setMissing(config, 'lendablePercent', 0),
});
register('flowcontrol', ['v1'], {
  LimitedPriorityLevelConfiguration: (config) => {
    setMissing(config, 'nominalConcurrencyShares', 30);
    setMissing(config, 'lendablePercent', 0);
  },
});
register('flowcontrol', ['v1beta1', 'v1beta2'], {
  LimitedPriorityLevelConfiguration: (config) => {
    setZero(config, 'assuredConcurrencyShares', 30);
    setMissing(config, 'lendablePercent', 0);
  },
});
register('flowcontrol', ['v1beta3'], {
  PriorityLevelConfiguration: (object) => {
    const limited = own(own(object, 'spec'), 'limited');
    const keepsZero = own(own(own(object, 'metadata'), 'annotations'), KEEP_ZERO_SHARES) !== undefined;
    if (isObject(limited) && !keepsZero) setZero(limited, 'nominalConcurrencyShares', 30);
  },
});

/** Defaulters by Go struct name. */
export const DEFAULTERS: ReadonlyMap<string, Defaulter> = table;
