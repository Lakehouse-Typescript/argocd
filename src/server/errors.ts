/** Gives errors the gRPC status that they have in the original. */
import { apiServerError, goStatusOf, type Interceptor, RpcError, statusOf } from '../rpc/index.ts';

/**
 * Gives the errors of all services the status that clients expect: `Unknown` when they have none of their own, as Go
 * does. The REST API and the retries of clients depend on it. Replaces `mapErrors`.
 */
export const goStatusCodes: Interceptor = async (_call, next) => {
  try {
    return await next();
  } catch (error) {
    const { code, message, details } = goStatusOf(apiServerError(error));
    throw new RpcError(code, message, { cause: error, details });
  }
};

/**
 * Runs `work` and gives its errors the status that fits their code. For what the original gets from Kubernetes, where
 * a missing object is `NotFound` for the client too.
 */
export function withStatus<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    const { code, message } = statusOf(error);
    throw new RpcError(code, message, { cause: error });
  }
}
