/** Google Cloud identities: credentials files and the metadata server, as Application Default Credentials. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readUserFile } from '../cli/files.ts';
import type { Environment } from '../env.ts';
import { ArgoError, isArgoError, withContext } from '../errors.ts';
import type { HttpRequest } from '../git/http.ts';
import { queryEscape } from '../gotemplate/url.ts';
import { getString, type JsonObject, parseJsonObject, stringifyJson } from '../json/index.ts';
import { ExpiringCache } from './cache.ts';
import { federatedToken } from './google-federation.ts';
import { googleKeyToken } from './google-key.ts';
import { type CloudAnswer, DIRECT, sendCloudRequest } from './http.ts';
import { type AccessToken, readToken } from './oauth.ts';

/** What the metadata server says. */
export type MetadataAnswer = Omit<CloudAnswer, 'headers'>;

/** Options of {@link GoogleCredentials}. */
export interface GoogleCredentialsOptions {
  readonly env: Environment;
  /** What the tokens give access to. By default all that the identity or the pod may use. */
  readonly scopes?: readonly string[];
  /** A credentials file that is used instead of the default ones. */
  readonly keyFile?: string | undefined;
  /** Sends the requests to the metadata server. */
  readonly sendToMetadata?: (request: HttpRequest) => Promise<MetadataAnswer>;
}

const METADATA_TIMEOUT_MS = 5000;
const MARGIN_MS = 60_000;

/** Finds the identity of this process like Google's libraries, and keeps its token until shortly before it expires. */
export class GoogleCredentials {
  readonly #options: GoogleCredentialsOptions;
  readonly #tokens = new ExpiringCache<AccessToken>();

  constructor(options: GoogleCredentialsOptions) {
    this.#options = options;
  }

  /** The current token. */
  async token(signal: AbortSignal | undefined): Promise<AccessToken> {
    const file = await this.#file();
    // The file can change at any time.
    return this.#tokens.get(file ? stringifyJson(file) : '', MARGIN_MS, signal, () => {
      if (!file) return this.#metadataToken(signal);
      const options = { scopes: this.#options.scopes, signal };
      return federatedToken(file, options) ?? googleKeyToken(file, options);
    });
  }

  /** The credentials file; `undefined` when there is none. */
  async #file(): Promise<JsonObject | undefined> {
    const { env, keyFile } = this.#options;
    if (keyFile) return withContext('google', readCredentials(readUserFile(keyFile)));
    const path = env['GOOGLE_APPLICATION_CREDENTIALS'];
    const context = 'google: error getting credentials using';
    if (path) {
      const file = readCredentials(readUserFile(path));
      return withContext(`${context} GOOGLE_APPLICATION_CREDENTIALS environment variable`, file);
    }
    const known = join(env['HOME'] || homedir(), '.config/gcloud/application_default_credentials.json');
    const text = await readUserFile(known).catch(() => undefined);
    if (text === undefined) return undefined;
    return withContext(`${context} well-known file (${known})`, readCredentials(text));
  }

  async #metadataToken(signal: AbortSignal | undefined): Promise<AccessToken> {
    const { env, scopes = [], sendToMetadata: send = sendCloudRequest } = this.#options;
    const query = scopes.length > 0 ? `?scopes=${queryEscape(scopes.join(','))}` : '';
    const host = env['GCE_METADATA_HOST'] || 'metadata.google.internal';
    let answer: MetadataAnswer;
    try {
      answer = await send({
        ...DIRECT,
        url: `http://${host}/computeMetadata/v1/instance/service-accounts/default/token${query}`,
        headers: { 'Metadata-Flavor': 'Google' },
        timeoutMs: METADATA_TIMEOUT_MS,
        signal,
      });
    } catch (error) {
      if (isArgoError(error, 'ABORTED')) throw error;
      // This is no machine of Google.
      throw new ArgoError(
        'UNAUTHENTICATED',
        'google: could not find default credentials. See https://cloud.google.com/docs/authentication/external/set-up-adc for more information',
        { cause: error },
      );
    }
    if (answer.status !== 200) {
      const reason = `the metadata service answered ${answer.statusText}`;
      throw new ArgoError('UNAUTHENTICATED', `google: could not find default credentials: ${reason}`);
    }
    return readToken(answer.text);
  }
}

async function readCredentials(content: string | Promise<string>): Promise<JsonObject> {
  const text = await content;
  let file: JsonObject;
  try {
    file = parseJsonObject(text);
  } catch {
    // The error of the parser quotes the text, which can be a secret.
    throw new ArgoError('CONFIG_INVALID', 'the credentials file is not a JSON object');
  }
  if (getString(file, 'type') === '')
    throw new ArgoError('CONFIG_INVALID', "missing 'type' field in credentials");
  return file;
}
