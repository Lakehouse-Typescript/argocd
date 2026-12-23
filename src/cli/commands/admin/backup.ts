/** What `argocd admin export` and `import` share. */
import type { KubernetesObject } from '../../../kube/types.ts';
import { nameOf } from '../../../kube/types.ts';
import { isManagedByArgoCd } from '../../../settings/index.ts';
import { configMapData } from '../../../settings/objects.ts';
import { SECRET_TYPE_LABEL } from '../../../settings/settings-store.ts';
import type { Cli } from '../../cli.ts';
import type { KubeAccess } from '../../kube.ts';
import { CONFIG_MAPS } from './common.ts';

/** The ConfigMaps with settings that users make, in the order of an export. */
export const MAIN_CONFIG_MAPS = [
  'argocd-cm',
  'argocd-rbac-cm',
  'argocd-ssh-known-hosts-cm',
  'argocd-tls-certs-cm',
] as const;

/** True for secrets with settings, clusters, repositories and credentials. */
export const isArgoCdSecret = (secret: KubernetesObject): boolean =>
  nameOf(secret) === 'argocd-secret' ||
  secret.metadata?.labels?.[SECRET_TYPE_LABEL] !== undefined ||
  isManagedByArgoCd(secret);

/** In which namespaces, besides that of Argo CD, there are applications and application sets. */
export interface OtherNamespaces {
  readonly apps: readonly string[];
  readonly sets: readonly string[];
}

/** The namespaces of the flags, or else those that the settings of the server programs name. */
export async function chosenNamespaces(
  cli: Cli,
  { client, namespace }: KubeAccess,
  flags: {
    readonly 'application-namespaces': readonly string[];
    readonly 'applicationset-namespaces': readonly string[];
  },
): Promise<OtherNamespaces> {
  const { 'application-namespaces': apps, 'applicationset-namespaces': sets } = flags;
  if (apps.length > 0 && sets.length > 0) return { apps, sets };
  const options = { namespace, signal: cli.signal };
  const data = configMapData(await client.get(CONFIG_MAPS, 'argocd-cmd-params-cm', options));
  const read = (key: string): string[] =>
    (data.get(key) ?? '')
      .split(',')
      .filter((name) => name !== '')
      .map((name) => name.trim());
  return {
    apps: apps.length > 0 ? apps : read('application.namespaces'),
    sets: sets.length > 0 ? sets : read('applicationsetcontroller.namespaces'),
  };
}
