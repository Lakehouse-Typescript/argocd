/** The health of an application, which is that of its least healthy resource. */
import type { Application, HealthStatus, HealthStatusCode } from '../api/types.ts';
import { errorMessage } from '../errors.ts';
import {
  type HealthOverride,
  isWorseHealth,
  resourceHealth,
  resourceHealthOrUnknown,
} from '../health/index.ts';
import { withoutEmpty } from '../json/index.ts';
import {
  annotationOf,
  gvkOf,
  type KubernetesObject,
  nameOf,
  namespaceOf,
  type ResourceKey,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isHook, isSkipped } from '../sync/annotations.ts';
import { identityOf, isApplicationItself } from './ownership.ts';

/** Annotation of live objects that must not count for the health of their application. */
export const IGNORE_HEALTH_CHECK_ANNOTATION = 'argocd.argoproj.io/ignore-healthcheck';

/** How many resources a health message names. */
const MAX_CAUSES = 3;

/** A resource of the application, wanted or live. */
export interface HealthInput extends ResourceKey {
  target?: KubernetesObject | undefined;
  live?: KubernetesObject | undefined;
}

/** Health of an application and of its resources. */
export interface ApplicationHealth {
  status: HealthStatusCode;
  /** Names the resources that are the reason for the status. */
  message: string;
  /** For each resource; `undefined` for those without a notion of health. */
  resources: (HealthStatus | undefined)[];
  /** The first check that failed. */
  error?: string;
}

const isApplication = ({ group, kind }: ResourceKey): boolean =>
  group === 'argoproj.io' && kind === 'Application';

/** Determines the health of an application from its resources. Hooks do not count. */
export function applicationHealth(
  application: Application,
  resources: readonly HealthInput[],
  override: HealthOverride | undefined,
  logger: Logger = silentLogger,
): ApplicationHealth {
  let status: HealthStatusCode = 'Healthy';
  let causes: ResourceKey[] = [];
  let error: string | undefined;
  let hasResources = false;
  let hasLiveResources = false;

  const check = (resource: HealthInput): HealthStatus | undefined => {
    const { target, live } = resource;
    if ((target && isSkipped(target)) || (live && isHook(live))) return undefined;
    hasResources = true;
    // Missing resources make the application out of sync, not unhealthy.
    if (!live) return { status: 'Missing' };
    hasLiveResources = true;
    if (annotationOf(live, IGNORE_HEALTH_CHECK_ANNOTATION) === 'true') return undefined;
    // An application that manages itself must not have an influence on its own health.
    if (isApplicationItself(application, identityOf(live))) return undefined;
    let found: ReturnType<typeof resourceHealth>;
    try {
      found = resourceHealth(live, override);
    } catch (cause) {
      const { kind } = gvkOf(live);
      const problem = `failed to get resource health for "${kind}" with name "${nameOf(live)}" in namespace "${namespaceOf(live)}": ${errorMessage(cause)}`;
      logger.warn(problem);
      error ??= problem;
      found = resourceHealthOrUnknown(live, override);
    }
    if (!found) return undefined;
    const { status: code, message } = found;
    if (code === '') return withoutEmpty<HealthStatus>({ message });
    const health = withoutEmpty<HealthStatus>({ status: code, message });
    if (isApplication(resource) && (code === 'Missing' || code === 'Unknown')) return health;
    if (isWorseHealth(status, code)) {
      status = code;
      causes = [resource];
    } else if (status === code && status !== 'Healthy') causes.push(resource);
    return health;
  };

  const results = resources.map(check);
  if (hasResources && !hasLiveResources && isWorseHealth(status, 'Missing')) {
    status = 'Missing';
    causes = [];
  }
  return { status, message: describeCauses(causes), resources: results, ...(error ? { error } : {}) };
}

function describeCauses(causes: readonly ResourceKey[]): string {
  if (causes.length === 0) return '';
  const names = causes.slice(0, MAX_CAUSES).map(({ group, kind, namespace, name }) => {
    const type = group ? `${group}/${kind}` : kind;
    return `${type}:${namespace ? `${namespace}/` : ''}${name}`;
  });
  const others = causes.length - MAX_CAUSES;
  return `Caused by ${names.join(', ')}${others > 0 ? ` and ${others} more` : ''}`;
}
