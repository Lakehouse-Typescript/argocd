/** The API server in this process, for users who have access to the cluster but not to a server. */
import { ArgoError, errorMessage } from '../errors.ts';
import type { Cli } from './cli.ts';
import type { LocalServer } from './headless.ts';
import { type KubeAccess, kubeConnection } from './kube.ts';

/** Starts the server on a free port that only this computer can reach. It ends with the command. */
export function startCoreServer(cli: Cli): Promise<LocalServer> {
  // Only the messages of the command itself are of interest.
  cli.log.setLevel('error');
  return startServer(cli, { address: 'localhost', port: 0 });
}

/** Starts a server for the cluster that the flags choose. It ends with the command. */
export async function startServer(
  cli: Cli,
  listen: { readonly address: string; readonly port: number },
): Promise<LocalServer> {
  const { io, options, log } = cli;
  if (io.startServer === undefined)
    throw new ArgoError('UNIMPLEMENTED', 'this program has no API server for --core');
  let access: Omit<KubeAccess, 'client'>;
  try {
    access = kubeConnection(cli);
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `error creating client config: ${errorMessage(error)}`);
  }
  return cli.use(
    await io.startServer({
      ...listen,
      ...access,
      names: {
        redis: options['redis-name'],
        redisHaProxy: options['redis-haproxy-name'],
        repoServer: options['repo-server-name'],
      },
      redisCompression: options['redis-compress'],
      logger: log,
      signal: io.signal,
    }),
  );
}
