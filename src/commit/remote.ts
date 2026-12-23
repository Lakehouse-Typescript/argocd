/** The commit server as a service of its own that the application controller calls over the network. */
import { type ClientOptions, RpcClient, withRpcErrors } from '../rpc/index.ts';
import type { ServerExtra, CommitService as Service } from '../rpc/services.ts';
import type { CommitService } from './types.ts';

const NAME = 'CommitService';

/** A connection to a commit server. */
export interface CommitServerConnection extends CommitService, AsyncDisposable {
  close(): Promise<void>;
}

/** Calls a commit server at another address, ours or that of the original. */
export function connectCommitServer(options: ClientOptions): CommitServerConnection {
  const client = new RpcClient(options);
  const service: CommitService = client.service(NAME);
  const close = (): Promise<void> => client.close();
  return Object.assign(service, { close, [Symbol.asyncDispose]: close });
}

/** The implementation of the gRPC service, for a `Dispatcher`. */
export function commitServerHandlers(service: CommitService): {
  [NAME]: Service<ServerExtra>;
} {
  return { [NAME]: withRpcErrors(service) };
}
