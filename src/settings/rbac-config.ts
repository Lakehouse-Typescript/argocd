/** Keeps the access policies up to date with the ConfigMap `argocd-rbac-cm`. */
import { errorMessage, isArgoError } from '../errors.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { DEFAULT_SCOPES, type Enforcer, type ProjectAwareEnforcer, policyCsv } from '../rbac/index.ts';
import { decodeYaml, list, text } from './go-decode.ts';
import type { ObjectSource } from './object-source.ts';
import { ObjectStore } from './object-store.ts';
import { configMapData } from './objects.ts';
import { wrapCause } from './status-error.ts';

const RBAC_CONFIG_MAP = 'argocd-rbac-cm';

/** Who gets the policies. */
export interface PolicyTargets {
  readonly enforcer: Enforcer;
  /** Gets the claims that hold the groups of a user. */
  readonly projectEnforcer?: ProjectAwareEnforcer;
}

/** Takes over the policies of a ConfigMap. Throws when the scopes or the policies are malformed. */
function applyRbacConfig(configMap: KubernetesObject, targets: PolicyTargets): void {
  const { enforcer, projectEnforcer } = targets;
  const data = configMapData(configMap);
  enforcer.setDefaultRole(data.get('policy.default') ?? '');
  enforcer.setMatchMode(data.get('policy.matchMode') ?? '');
  if (projectEnforcer) projectEnforcer.scopes = scopesOf(data.get('scopes') ?? '');
  enforcer.setUserPolicy(policyCsv(Object.fromEntries(data)));
}

function scopesOf(yaml: string): readonly string[] {
  if (yaml === '') return DEFAULT_SCOPES;
  try {
    return decodeYaml(yaml, list(text)) ?? [];
  } catch (error) {
    throw wrapCause('error unmarshalling scopes', error);
  }
}

/**
 * Applies the policies, and applies them again after every change until the signal is aborted. Policies that are
 * malformed at the start are an error; later ones are logged, and all requests are denied until they are corrected.
 */
export async function followRbacConfig(
  source: ObjectSource,
  targets: PolicyTargets,
  options: { signal: AbortSignal; logger?: Logger; onReady?: () => void },
): Promise<void> {
  const { signal, logger = silentLogger, onReady = () => undefined } = options;
  let appliedVersion: string | undefined;
  const apply = (configMap: KubernetesObject): void => {
    appliedVersion = configMap.metadata?.resourceVersion;
    applyRbacConfig(configMap, targets);
  };
  const first = await source.get('ConfigMap', RBAC_CONFIG_MAP, signal).catch((error: unknown) => {
    if (isArgoError(error, 'NOT_FOUND')) return undefined;
    throw wrapCause(`error getting RBAC configmap "${RBAC_CONFIG_MAP}"`, error);
  });
  try {
    if (first) apply(first);
  } catch (error) {
    throw wrapCause('error syncing RBAC policy update', error);
  }
  onReady();
  const store = new ObjectStore(source, 'ConfigMap', { name: RBAC_CONFIG_MAP }, logger);
  store.onChange(({ after }) => {
    if (after === undefined || after.metadata?.resourceVersion === appliedVersion) return;
    try {
      apply(after);
      logger.info(`RBAC ConfigMap '${nameOf(after)}' updated`);
    } catch (error) {
      logger.error(errorMessage(error));
    }
  });
  await store.run(signal, () => undefined);
}
