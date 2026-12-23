/** Clusters and repositories as users may see them: without credentials. */
import type { Cluster, Repository } from '../api/types.ts';
import { withoutEmpty } from '../json/index.ts';

/** The cluster without credentials. All fields that may be shown are named here, so that new ones stay hidden. */
export function sanitizedCluster(cluster: Cluster): Cluster {
  const { server, name, project, namespaces, clusterResources } = cluster;
  const { shard, labels, annotations, info, refreshRequestedAt, configHash } = cluster;
  // The API accepts clusters without these parts of the configuration.
  const { awsAuthConfig, proxyUrl, disableCompression, tlsClientConfig }: Partial<Cluster['config']> =
    cluster.config ?? {};
  return {
    server,
    name,
    ...withoutEmpty<Cluster>({ project, namespaces, clusterResources, refreshRequestedAt }),
    ...(shard !== undefined && { shard }),
    ...(labels && { labels }),
    ...(annotations && { annotations }),
    ...(info && { info }),
    ...(configHash !== undefined && { configHash }),
    config: {
      // The command of a credential plugin is left out as a whole: its arguments could hold secrets.
      ...(awsAuthConfig && { awsAuthConfig }),
      ...withoutEmpty({ proxyUrl, disableCompression }),
      tlsClientConfig: {
        insecure: tlsClientConfig?.insecure ?? false,
        ...withoutEmpty({ serverName: tlsClientConfig?.serverName }),
      },
    },
  };
}

/** The repository without credentials, with its type filled in. */
export function sanitizedRepository(repository: Repository): Repository {
  const { repo, name, username, proxy, noProxy, project, depth } = repository;
  const { enableLfs, enableOCI, forceHttpBasicAuth, inheritedCreds } = repository;
  const { githubAppID, githubAppInstallationID, githubAppEnterpriseBaseUrl } = repository;
  const { useAzureWorkloadIdentity, azureActiveDirectoryEndpoint } = repository;
  const { azureServicePrincipalClientId, azureServicePrincipalTenantId } = repository;
  return {
    repo,
    type: repository.type || (repo.startsWith('oci://') ? 'oci' : 'git'),
    ...withoutEmpty<Repository>({ name, username, proxy, noProxy, project, depth }),
    ...withoutEmpty<Repository>({
      insecure: repository.insecureIgnoreHostKey || repository.insecure || repository.insecureOCIForceHttp,
    }),
    ...withoutEmpty<Repository>({ enableLfs, enableOCI, forceHttpBasicAuth, inheritedCreds }),
    ...withoutEmpty<Repository>({ githubAppID, githubAppInstallationID, githubAppEnterpriseBaseUrl }),
    ...withoutEmpty<Repository>({ useAzureWorkloadIdentity, azureActiveDirectoryEndpoint }),
    ...withoutEmpty<Repository>({ azureServicePrincipalClientId, azureServicePrincipalTenantId }),
  };
}
