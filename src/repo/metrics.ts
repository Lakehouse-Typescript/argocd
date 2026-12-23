/** What a repo server measures. */
import type { GitOperation } from '../git/client.ts';

/** Receives the measurements behind the `argocd_git_request_*` and `argocd_repo_*` metrics of the original. */
export interface RepoMetrics {
  /** A request to a Git server starts. The result is called when it ends. */
  gitRequest(operation: GitOperation, repoUrl: string): () => void;
  /** A request that was not answered from the cache starts. The result is called when it ends. */
  pendingRequest(repoUrl: string): () => void;
  /** A request waited this long because of the limit for parallel work. */
  parallelismWait(milliseconds: number): void;
}

/** Drops all measurements. */
export const noMetrics: RepoMetrics = {
  gitRequest: () => () => {},
  pendingRequest: () => () => {},
  parallelismWait() {},
};
