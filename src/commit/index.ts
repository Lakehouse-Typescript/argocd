/** Writes hydrated manifests to Git: the commit server of the source hydrator. */
export { type HydrationMetadata, hydrationMetadata, renderCommitMessage } from './metadata.ts';
export { type CommitMetrics, commitMetrics, noMetrics, type SigningFailure } from './metrics.ts';
export { type CommitServerConnection, commitServerHandlers, connectCommitServer } from './remote.ts';
export { CommitServer, type CommitServerOptions, commitServerOptionsFromEnv } from './server.ts';
export type { SigningKeyOptions } from './signing.ts';
export type * from './types.ts';
