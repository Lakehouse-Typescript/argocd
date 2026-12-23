/** Access tokens for the Google Cloud identity whose key is in a file. */
import { ArgoError } from '../errors.ts';
import { getString, type JsonObject } from '../json/index.ts';
import {
  type AccessToken,
  readPrivateKey,
  requestOAuthToken,
  signJwt,
  type TokenRequestOptions,
} from './oauth.ts';

/** Access to everything that the identity may use. */
export const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Options of {@link googleKeyToken}. */
export interface GoogleTokenOptions extends TokenRequestOptions {
  /** What the token gives access to; {@link CLOUD_PLATFORM} by default. */
  readonly scopes?: readonly string[] | undefined;
}

/** A token for the service account or the user whose key is in a credentials file. */
export async function googleKeyToken(file: JsonObject, options: GoogleTokenOptions): Promise<AccessToken> {
  const { scopes = [CLOUD_PLATFORM], ...transport } = options;
  const field = (name: string): string => getString(file, name);
  const type = field('type');
  const url = field('token_uri') || TOKEN_URL;
  if (type === 'authorized_user') {
    const form = {
      grant_type: 'refresh_token',
      client_id: field('client_id'),
      client_secret: field('client_secret'),
      refresh_token: field('refresh_token'),
    };
    return requestOAuthToken(url, form, transport);
  }
  if (type !== 'service_account')
    throw new ArgoError('UNIMPLEMENTED', `Google credentials of type "${type}" are not supported`);
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: field('client_email'),
    scope: scopes.join(' '),
    aud: url,
    iat: now,
    exp: now + 3600,
  };
  const key = readPrivateKey(field('private_key'), 'private key should be a PEM or plain PKCS1 or PKCS8');
  const form = {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: signJwt({ alg: 'RS256', typ: 'JWT', kid: field('private_key_id') }, claims, key),
  };
  return requestOAuthToken(url, form, transport);
}
