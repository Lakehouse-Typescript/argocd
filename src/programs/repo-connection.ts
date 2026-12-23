/** How the other programs reach the repo server. */
import type { Cli } from '../cli/cli.ts';
import { EnvironmentReader } from '../env.ts';
import { connectRepoServer, type RepoServerConnection } from '../repo/remote.ts';
import type { RepoServerOptions } from './flags.ts';
import { maxGrpcMessageSize } from './grpc-service.ts';
import { repoServerTls } from './tls.ts';

/** Attempts for calls that fail because the repo server cannot be reached. */
const ATTEMPTS = 3;

/** Connects with the first call. `component` is the directory with its certificate for `--repo-server-strict-tls`. */
export async function openRepoServer(
  cli: Cli,
  component: string,
  flags: RepoServerOptions,
): Promise<RepoServerConnection> {
  const timeoutMs = flags['repo-server-timeout-seconds'] * 1000;
  return cli.use(
    connectRepoServer({
      address: flags['repo-server'],
      tls: await repoServerTls(cli, component, flags),
      attempts: ATTEMPTS,
      ...(timeoutMs > 0 && { timeoutMs }),
      maxMessageSize: maxGrpcMessageSize(new EnvironmentReader(cli.env)),
    }),
  );
}
