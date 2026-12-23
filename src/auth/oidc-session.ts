/** The tokens of one login, which the server keeps to renew the session in the background. */
import { ArgoError } from '../errors.ts';
import { decodeJson, integer, strictText, struct } from '../settings/go-decode.ts';
import type { OAuthToken } from './oauth2.ts';

/** The tokens and what is needed to get new ones. */
export interface OidcSession {
  readonly redirectUrl: string;
  readonly token: OAuthToken;
  /** When the user logged in. */
  readonly startedAt: Date | undefined;
}

const TOKEN = struct('oauth2.Token', {
  access_token: strictText,
  token_type: strictText,
  refresh_token: strictText,
  expiry: strictText,
  expires_in: integer,
});

const SESSION = struct('oidc.OidcTokenCache', {
  redirect_url: strictText,
  token: TOKEN,
  token_extra_id_token: strictText,
  session_start: strictText,
});

/** How the original writes a missing time. */
const NO_TIME = '0001-01-01T00:00:00Z';

const timeText = (time: Date | undefined): string => time?.toISOString() ?? NO_TIME;

const readTime = (text = NO_TIME): Date | undefined => (text === NO_TIME ? undefined : new Date(text));

/** Writes a session in the format of the original, so that both can share a cache while one replaces the other. */
export function serializeSession({ redirectUrl, token, startedAt }: OidcSession): string {
  return JSON.stringify({
    redirect_url: redirectUrl,
    token: {
      access_token: token.accessToken,
      ...(token.tokenType !== '' && { token_type: token.tokenType }),
      ...(token.refreshToken !== '' && { refresh_token: token.refreshToken }),
      expiry: timeText(token.expiry),
      ...(token.expiresIn !== 0 && { expires_in: token.expiresIn }),
    },
    token_extra_id_token: token.idToken ?? '',
    session_start: timeText(startedAt),
  });
}

/** Reads the result of {@link serializeSession}. Throws INVALID_ARGUMENT. */
export function parseSession(json: string): OidcSession {
  const session = decodeJson(json, SESSION);
  const token = session?.token;
  if (token === undefined) throw new ArgoError('INVALID_ARGUMENT', 'empty token');
  return {
    redirectUrl: session?.redirect_url ?? '',
    token: {
      accessToken: token.access_token ?? '',
      tokenType: token.token_type ?? '',
      refreshToken: token.refresh_token ?? '',
      expiry: readTime(token.expiry),
      expiresIn: Number(token.expires_in ?? 0),
      idToken: session?.token_extra_id_token ?? '',
    },
    startedAt: readTime(session?.session_start),
  };
}
