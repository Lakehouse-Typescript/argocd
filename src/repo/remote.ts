/** The repo server as a service of its own that other programs call over the network. */
import { type ClientOptions, RpcClient, withRpcErrors } from '../rpc/index.ts';
import type { RepoServerService, ServerExtra } from '../rpc/services.ts';
import type { RepoService } from './types.ts';

const NAME = 'repository.RepoServerService';

/** A connection to a repo server. */
export interface RepoServerConnection extends RepoService, AsyncDisposable {
  close(): Promise<void>;
}

/** Calls a repo server at another address, ours or that of the original. */
export function connectRepoServer(options: ClientOptions): RepoServerConnection {
  const client = new RpcClient(options);
  const service: RepoService = client.service(NAME);
  const close = (): Promise<void> => client.close();
  return Object.assign(service, { close, [Symbol.asyncDispose]: close });
}

/** The implementation of the gRPC service, for a `Dispatcher`. */
export function repoServerHandlers(service: RepoService): { [NAME]: RepoServerService<ServerExtra> } {
  return { [NAME]: withRpcErrors(service) };
}
