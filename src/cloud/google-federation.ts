/**
 * Google identities that build on another one: tokens of other identity providers, and service accounts that somebody
 * may impersonate.
 *
 * Such a file names local files and URLs, and where to send what they contain. It is only used for the identity of the
 * process itself, never for the credentials of a repository.
 */
import { readFile } from 'node:fs/promises';
import { ArgoError } from '../errors.ts';
import { basicAuth } from '../git/http.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getArray, getNumber, getObject, getString, type JsonObject, stringifyJson } from '../json/index.ts';
import { CLOUD_PLATFORM, type GoogleTokenOptions, googleKeyToken } from './google-key.ts';
import { type CloudAnswer, readAnswer, sendCloudRequest } from './http.ts';
import { type AccessToken, requestOAuthToken } from './oauth.ts';

const invalid = (problem: string): ArgoError => new ArgoError('CONFIG_INVALID', `oauth2/google: ${problem}`);

/** A token for a file that builds on another identity; `undefined` for other types of files. */
export function federatedToken(
  file: JsonObject,
  options: GoogleTokenOptions,
): Promise<AccessToken> | undefined {
  const type = getString(file, 'type');
  if (type === 'external_account') return externalToken(file, options);
  if (type === 'impersonated_service_account') return impersonatedToken(file, options);
  return undefined;
}

/** Exchanges the token of another identity provider. */
async function externalToken(file: JsonObject, options: GoogleTokenOptions): Promise<AccessToken> {
  const { scopes = [CLOUD_PLATFORM], signal } = options;
  const [audience = '', subjectType = ''] = ['audience', 'subject_token_type'].map((name) => {
    const value = getString(file, name);
    if (value === '') throw invalid(`${name} must be set in credentials of an external account`);
    return value;
  });
  const impersonationUrl = getString(file, 'service_account_impersonation_url');
  const clientId = getString(file, 'client_id');
  const project = getString(file, 'workforce_pool_user_project');
  const form = {
    audience,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token_type: subjectType,
    subject_token: await subjectToken(getObject(file, 'credential_source') ?? {}, signal),
    scope: impersonationUrl ? CLOUD_PLATFORM : scopes.join(' '),
    ...(project !== '' && clientId === '' && { options: stringifyJson({ userProject: project }) }),
  };
  const authorization = clientId ? basicAuth(clientId, getString(file, 'client_secret')) : undefined;
  const url = getString(file, 'token_url') || 'https://sts.googleapis.com/v1/token';
  const token = await requestOAuthToken(url, form, {
    signal,
    ...(authorization !== undefined && { headers: { authorization } }),
  });
  if (!impersonationUrl) return token;
  const lifetime = getNumber(file, 'service_account_impersonation', 'token_lifetime_seconds');
  return impersonate(impersonationUrl, token.token, { scopes, signal, lifetime });
}

/** The token that the other provider has put into a file, or offers at a URL. */
async function subjectToken(source: JsonObject, signal: AbortSignal | undefined): Promise<string> {
  const file = getString(source, 'file');
  const url = getString(source, 'url');
  const isOther = getString(source, 'environment_id') !== '' || (file === '' && url === '');
  if (isOther) {
    throw new ArgoError(
      'UNIMPLEMENTED',
      'Google credentials of an external account are only supported with a file or a URL as credential_source',
    );
  }
  const text = file ? (await readSubjectFile(file)).trim() : await fetchSubject(url, source, signal);
  if (getString(source, 'format', 'type') !== 'json') return text;
  const name = getString(source, 'format', 'subject_token_field_name');
  const token = getString(readAnswer(text, 'the credential source'), name);
  if (token === '') throw invalid('provided subject_token_field_name not found in credentials');
  return token;
}

const readSubjectFile = (path: string): Promise<string> =>
  readFile(path, 'utf8').catch((error: unknown) => {
    const problem = `oauth2/google/externalaccount: failed to open credential file ${quote(path)}`;
    throw new ArgoError('CONFIG_INVALID', problem, { cause: error });
  });

async function fetchSubject(
  url: string,
  source: JsonObject,
  signal: AbortSignal | undefined,
): Promise<string> {
  const headers = Object.fromEntries(
    Object.entries(getObject(source, 'headers') ?? {}).map(([name, value]) => [name, String(value)]),
  );
  return successful(await sendCloudRequest({ url, headers, signal }));
}

/** Uses the credentials inside the file to become the service account. */
async function impersonatedToken(file: JsonObject, options: GoogleTokenOptions): Promise<AccessToken> {
  const { scopes = [CLOUD_PLATFORM], signal } = options;
  const url = getString(file, 'service_account_impersonation_url');
  const source = getObject(file, 'source_credentials');
  if (url === '' || !source) {
    throw invalid("missing 'source_credentials' field or 'service_account_impersonation_url' in credentials");
  }
  const { token } = await googleKeyToken(source, options);
  return impersonate(url, token, { scopes, signal, delegates: getArray(file, 'delegates') });
}

interface Impersonation {
  readonly scopes: readonly string[];
  readonly delegates?: readonly unknown[];
  /** In seconds. */
  readonly lifetime?: number | undefined;
  readonly signal: AbortSignal | undefined;
}

async function impersonate(url: string, token: string, wanted: Impersonation): Promise<AccessToken> {
  const { scopes, delegates = [], lifetime = 3600, signal } = wanted;
  const answer = await sendCloudRequest({
    url,
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: stringifyJson({
      ...(delegates.length > 0 && { delegates }),
      lifetime: `${lifetime}s`,
      scope: scopes,
    }),
    signal,
  });
  const body = readAnswer(successful(answer), 'the credentials service');
  const expiresAt = Date.parse(getString(body, 'expireTime'));
  if (Number.isNaN(expiresAt)) throw invalid('unable to parse expiry');
  return { token: getString(body, 'accessToken'), expiresAt };
}

function successful({ status, text }: CloudAnswer): string {
  if (status >= 200 && status <= 299) return text;
  const code = status < 500 ? 'UNAUTHENTICATED' : 'UNAVAILABLE';
  throw new ArgoError(code, `oauth2/google: status code ${status}: ${text.slice(0, 1024)}`);
}
