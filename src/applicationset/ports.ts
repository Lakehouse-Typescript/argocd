/** What the ApplicationSet controller needs from the cluster, the settings and the repo server. */
import type { Repository } from '../api/types.ts';
import type { KubeClient } from '../cluster/client.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { ClusterGetter } from '../project/destinations.ts';
import type { RepoService } from '../repo/types.ts';

/** Reads and writes objects of the cluster that Argo CD runs in. A `KubeClient` fits. */
export type KubernetesApi = Pick<
  KubeClient,
  'get' | 'list' | 'listAll' | 'watchForever' | 'create' | 'update' | 'patch' | 'delete'
>;

/** Reads files of repositories. A `RepoService` fits. */
export type RepoFiles = Pick<
  RepoService,
  'getGitFiles' | 'getGitDirectories' | 'getOciFiles' | 'getOciDirectories'
>;

/** Clusters and repositories with their credentials. */
export interface AppSetDatabase extends ClusterGetter {
  /** All secrets that describe a cluster, from memory. */
  getClusterSecrets(): readonly KubernetesObject[];
  /** The repository with its credentials; one without any when the URL is not known. */
  getRepository(url: string, project: string): Promise<Repository>;
}
