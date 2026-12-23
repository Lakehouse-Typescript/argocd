/** Finds out who makes a call to the API, and refuses calls that need a session and have none. */
import { type Authenticator, cookiesOf, userIdentifier } from '../auth/index.ts';
import { type Interceptor, RENEW_TOKEN, type ServerCall } from '../rpc/index.ts';

/** Methods, and services with all their methods, that work without a session: the login page needs them. */
const PUBLIC = [
  '/session.SessionService/',
  '/version.VersionService/',
  '/cluster.SettingsService/Get',
  '/grpc.health.v1.Health/',
];

const isPublic = (path: string): boolean =>
  PUBLIC.some((name) => (name.endsWith('/') ? path.startsWith(name) : path === name));

/** Calls whose session has a problem, although it is known whose session it is. */
const broken = new WeakSet<ServerCall>();

/** Sets the claims of the user, and gives clients a new token when theirs ends soon. */
export function authenticateCalls(authenticator: Authenticator): Interceptor {
  return async (call, next) => {
    const { metadata, method } = call;
    const { claims, error, isRejected, renewedToken } = await authenticator.authenticate(
      {
        token: metadata.get('token'),
        authorization: metadata.getAll('authorization'),
        cookies: metadata
          .getAll('grpcgateway-cookie')
          .flatMap((cookie) => cookiesOf({ headers: { cookie } })),
      },
      call.signal,
    );
    call.claims = claims;
    if (error !== undefined) broken.add(call);
    if (renewedToken !== undefined) call.headers.set(RENEW_TOKEN, renewedToken);
    if (error !== undefined && isRejected && !isPublic(method.path)) throw error;
    return next();
  };
}

/** True when the call comes from a user with a valid session. */
export const isLoggedIn = (call: ServerCall): boolean =>
  userIdentifier(call.claims) !== '' && !broken.has(call);
