/** Services of this process that behave like services behind a network. */
import { goStatusOf, RpcError } from './status.ts';

/**
 * A service that fails like one that is called over the network. Users know the error messages of the repo server and
 * the commit server in that form, for example from the conditions of applications.
 */
export function withRpcErrors<T extends object>(service: T): T {
  return new Proxy(service, {
    get(target, name) {
      const method: unknown = Reflect.get(target, name);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]): unknown => {
        const result: unknown = method.apply(target, args);
        return result instanceof Promise ? result.catch(rethrow) : result;
      };
    },
  });
}

function rethrow(error: unknown): never {
  const { code, message, details } = goStatusOf(error);
  throw new RpcError(code, message, { cause: error, details });
}
