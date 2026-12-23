/** Ends the session of a browser: `/auth/logout`. */
import { redirect } from '../../auth/answers.ts';
import {
  cookiesOf,
  ISSUER,
  joinCookies,
  optionalNumberClaim,
  type SessionManager,
  stringClaim,
  TOKEN_COOKIE,
  tokenId,
} from '../../auth/index.ts';
import { errorMessage } from '../../errors.ts';
import type { Logger } from '../../log.ts';
import { type HttpHandler, respondText } from '../../rpc/index.ts';
import type { SettingsManager } from '../../settings/index.ts';

/** Longest time to store that a token is no longer valid. */
const REVOCATION_TIMEOUT = 10_000;

/** What the logout needs. */
export interface LogoutOptions {
  readonly settings: Pick<SettingsManager, 'getSettings'>;
  readonly sessions: Pick<SessionManager, 'verify' | 'revoke'>;
  readonly rootPath: string;
  readonly baseHref: string;
  readonly logger: Logger;
}

const trimSlashes = (text: string): string => text.replace(/^\/+/, '').replace(/\/+$/, '');

/** Fills in the logout URL of an OpenID Connect provider. */
export const logoutUrl = (template: string, token: string, returnTo: string): string =>
  template.replaceAll('{{token}}', () => token).replaceAll('{{logoutRedirectURL}}', () => returnTo);

/** Makes the handler that revokes the token in the cookies and sends the browser on, to the provider if it has a page. */
export function createLogoutHandler(options: LogoutOptions): HttpHandler {
  const { sessions, rootPath, baseHref, logger } = options;

  const revoke = async (id: string, expiresAt: number): Promise<void> => {
    const remaining = expiresAt * 1000 - Date.now();
    if (remaining <= 0) return;
    try {
      await sessions.revoke(id, remaining, AbortSignal.timeout(REVOCATION_TIMEOUT));
    } catch (error) {
      logger.warn(`failed to invalidate token '${id}': ${errorMessage(error)}`);
    }
  };

  return async (request, response) => {
    const settings = options.settings.getSettings();
    const host = request.headers.host ?? '';
    // Without a configured URL the scheme is unknown; the server redirects to HTTPS if it has a certificate.
    const ownUrl =
      settings.urlForRequest(host, request.url ?? '/') ||
      `http://${trimSlashes(host)}/${trimSlashes(rootPath)}`;
    const home = trimSlashes(ownUrl);

    const cookies = cookiesOf(request);
    let token: string;
    try {
      token = joinCookies(TOKEN_COOKIE, cookies);
    } catch (error) {
      respondText(response, 400, `Failed to retrieve ArgoCD auth token: ${errorMessage(error)}`);
      return;
    }
    if (token === '') {
      respondText(response, 400, 'Failed to retrieve ArgoCD auth token');
      return;
    }
    for (const { name } of cookies)
      if (name.startsWith(TOKEN_COOKIE))
        response.appendHeader('set-cookie', `${name}=; Path=/${trimSlashes(baseHref)}`);

    let target = home;
    try {
      const { claims } = await sessions.verify(token);
      const id = tokenId(claims);
      const expiresAt = optionalNumberClaim(claims, 'exp');
      if (id !== '' && expiresAt !== undefined) await revoke(id, expiresAt);
      const template = settings.oidcConfig?.logoutURL ?? '';
      if (template !== '' && stringClaim(claims, 'iss') !== ISSUER) target = logoutUrl(template, token, home);
    } catch (error) {
      logger.debug(`logout with a token that is not valid: ${errorMessage(error)}`);
    }
    redirect(request, response, target);
  };
}
