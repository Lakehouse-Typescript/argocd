/** Names and marks of the secrets that Argo CD creates for clusters and repositories. */
import { isIP } from 'node:net';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { SECRET_TYPE_LABEL } from './settings-store.ts';
import { parseSettingUrl } from './urls.ts';

/** Marks objects that Argo CD created, so that it may delete them. */
export const MANAGED_BY = 'managed-by';
const MANAGED_BY_ARGOCD = 'argocd.argoproj.io';

/** The 32-bit FNV-1a hash of a text. */
export function fnv32a(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text)) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

/** Name of the secret of a repository or of credentials. */
export const repositorySecretName = (prefix: string, url: string, project = ''): string =>
  `${prefix}-${fnv32a(url + project)}`;

/** Name of the secret of a cluster. Throws INVALID_ARGUMENT for a broken URL. */
export function clusterSecretName(server: string): string {
  return `cluster-${hostLabel(server).toLowerCase()}-${fnv32a(server)}`;
}

function hostLabel(server: string): string {
  const { host, scheme } = parseSettingUrl(server);
  if (scheme === '' && !server.startsWith('/')) {
    const reason = server === '' ? 'empty url' : 'invalid URI for request';
    throw new ArgoError('INVALID_ARGUMENT', `parse ${quote(server)}: ${reason}`);
  }
  const [, address] = /^\[([^\]]*)\]/.exec(host) ?? [];
  if (address === undefined) return host.replace(/:.*$/s, '');
  if (isIP(address) !== 6)
    throw new ArgoError('INVALID_ARGUMENT', `ParseAddr(${quote(address)}): unable to parse IP`);
  return shortAddress(address).replaceAll(':', '-');
}

/** The shortest form of an IPv6 address. */
function shortAddress(address: string): string {
  const [ip = '', zone] = address.split('%');
  const short = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  return zone === undefined ? short : `${short}%${zone}`;
}

/** A copy of a secret with the label for its type and the mark that Argo CD manages it. */
export const withSecretType = (secret: KubernetesObject, type: string): KubernetesObject => ({
  ...secret,
  metadata: {
    ...secret.metadata,
    annotations: { ...secret.metadata?.annotations, [MANAGED_BY]: MANAGED_BY_ARGOCD },
    labels: { ...secret.metadata?.labels, [SECRET_TYPE_LABEL]: type },
  },
});

/** True when Argo CD created the secret, or took it over by changing it. */
export const isManagedByArgoCd = (secret: KubernetesObject): boolean =>
  secret.metadata?.annotations?.[MANAGED_BY] === MANAGED_BY_ARGOCD;
