import type { CallOptions } from '../repo/types.ts';
import type { CommitService as RpcCommitService } from '../rpc/services.ts';

export type { CallOptions } from '../repo/types.ts';
export type {
  CommitHydratedManifestsRequest,
  CommitHydratedManifestsResponse,
  HydratedManifestDetails,
  PathDetails,
} from '../rpc/messages.ts';

/**
 * Writes hydrated manifests to a branch and returns the commit that has them. The messages are those of
 * `commit.proto`, so a client for another commit server can take the place of the {@link CommitServer} in this package.
 */
export type CommitService = RpcCommitService<[options?: CallOptions]>;
