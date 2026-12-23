/** Requests to GitHub as an installed app. */
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { ArgoError, errorMessage } from '../../errors.ts';
import { parseInt64, quote } from '../../gotemplate/strconv.ts';
import { formatUrl, parseUrl } from '../../gotemplate/url.ts';
import { decodeJson, list, type Shape, struct, text } from '../../settings/go-decode.ts';
import { orderedJson } from '../go-types.ts';
import { bearer, type Header, type HttpClient, type HttpResponse, JSON_CONTENT } from '../http.ts';

const ACCEPT = 'application/vnd.github.v3+json';
const PUBLIC_URL = 'https://api.github.com';

/** Identity of an app. */
export interface GitHubAppOptions {
  appID?: unknown;
  installationID?: unknown;
  privateKey?: string;
  enterpriseBaseURL?: string;
}

/** An answer with an error status. */
export class GitHubError extends ArgoError {
  readonly status: number;

  constructor(status: number, message: string) {
    super('UNAVAILABLE', message);
    this.status = status;
  }
}

const token = struct('accessToken', { token: text, expires_at: text });
const errorObject = struct('ErrorResponse', {
  message: text,
  errors: list(struct('Error', { resource: text, field: text, code: text, message: text })),
});

/** Sends requests with the token of an installation, which it renews when needed. */
export class GitHubApp {
  readonly #client: HttpClient;
  readonly #now: () => number;
  readonly #appId: string;
  readonly #installationId: string;
  readonly #key: KeyObject;
  readonly #tokenUrl: string;
  readonly #apiUrl: string;
  #token: { value: string; expiresAt: number } | undefined;
  /** When GitHub accepts requests again, after the last one that it allowed. */
  #limitedUntil = 0;

  /** Throws CONFIG_INVALID when an id or the key is not valid. */
  constructor(options: GitHubAppOptions, client: HttpClient, now: () => number) {
    this.#client = client;
    this.#now = now;
    this.#appId = toInt64(options.appID);
    this.#installationId = toInt64(options.installationID);
    this.#key = readKey(options.privateKey ?? '');
    const { enterpriseBaseURL } = options;
    this.#tokenUrl = `${(enterpriseBaseURL || PUBLIC_URL).replace(/\/+$/, '')}/app/installations/${this.#installationId}/access_tokens`;
    this.#apiUrl = enterpriseBaseURL ? enterpriseUrl(enterpriseBaseURL) : `${PUBLIC_URL}/`;
  }

  /**
   * Calls the REST API. `accept` replaces the media type, `answer` tells what to read from the answer. Throws a
   * {@link GitHubError}.
   */
  async call<T>(
    method: string,
    path: string,
    { body, accept = ACCEPT, answer }: { body?: unknown; accept?: string; answer?: Shape<T> },
    signal: AbortSignal,
  ): Promise<T | undefined> {
    const url = this.#apiUrl + path;
    if (this.#now() < this.#limitedUntil) {
      const reset = new Date(this.#limitedUntil).toISOString();
      const message = `API rate limit still exceeded until ${reset}, not making remote request.`;
      throw this.#limitError(method, url, message);
    }
    const value = await this.#validToken(signal);
    const headers: Header[] = [
      ['Accept', accept],
      ['Authorization', `token ${value}`],
      ['User-Agent', 'go-github/v69.2.0'],
      ['X-GitHub-Api-Version', '2022-11-28'],
    ];
    if (body !== undefined) headers.push(JSON_CONTENT);
    const text = body === undefined ? undefined : `${orderedJson(body, false)}\n`;
    const response = await this.#client.send({ method, url, headers, body: text }, signal);
    this.#rememberLimit(response);
    if (response.status === 202) {
      throw new GitHubError(202, 'job scheduled on GitHub side; try again later');
    }
    if (response.status < 200 || response.status > 299) throw this.#error(method, url, response);
    return answer && decodeJson(response.body, answer);
  }

  #rememberLimit({ headers }: HttpResponse): void {
    const isUsedUp = headers['x-ratelimit-remaining'] === '0';
    this.#limitedUntil = isUsedUp ? Number(headers['x-ratelimit-reset'] ?? 0) * 1000 : 0;
  }

  #limitError(method: string, url: string, message: string): GitHubError {
    const seconds = Math.max(0, Math.round((this.#limitedUntil - this.#now()) / 1000));
    const minutes = Math.floor(seconds / 60);
    const rest = minutes > 0 ? `${minutes}m${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
    return new GitHubError(403, `${method} ${url}: 403 ${message} [rate reset in ${rest}]`);
  }

  #error(method: string, url: string, { status, body }: HttpResponse): GitHubError {
    let details: ReturnType<typeof errorObject.read> = {};
    try {
      details = decodeJson(body, errorObject) ?? {};
    } catch {
      // The status has to be enough.
    }
    const { message = '', errors = [] } = details;
    if (status === 403 && this.#limitedUntil > 0) return this.#limitError(method, url, message);
    const shown = errors.map(
      (item) =>
        `{Resource:${item.resource ?? ''} Field:${item.field ?? ''} Code:${item.code ?? ''} Message:${item.message ?? ''}}`,
    );
    return new GitHubError(status, `${method} ${url}: ${status} ${message} [${shown.join(' ')}]`);
  }

  async #validToken(signal: AbortSignal): Promise<string> {
    if (this.#token && this.#token.expiresAt - 60_000 >= this.#now()) return this.#token.value;
    const id = this.#installationId;
    try {
      const response = await this.#client.send(
        {
          method: 'POST',
          url: this.#tokenUrl,
          // The original sends the media type twice.
          headers: [JSON_CONTENT, ['Accept', ACCEPT], ['Accept', ACCEPT], bearer(this.#jsonWebToken())],
          body: 'null\n',
        },
        signal,
      );
      if (response.status < 200 || response.status > 299) {
        throw new ArgoError(
          'UNAUTHENTICATED',
          `received non 2xx response status ${quote(response.statusText)} when fetching ${this.#tokenUrl}`,
        );
      }
      const answer = decodeJson(response.body, token) ?? {};
      this.#token = { value: answer.token ?? '', expiresAt: Date.parse(answer.expires_at ?? '') || 0 };
      return this.#token.value;
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ArgoError(
        'UNAUTHENTICATED',
        `could not refresh installation id ${id}'s token: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /** Proves that the request comes from the app. It is valid from half a minute ago, as clocks differ. */
  #jsonWebToken(): string {
    const issuedAt = Math.floor(this.#now() / 1000) - 30;
    const encode = (value: unknown): string => Buffer.from(orderedJson(value)).toString('base64url');
    const content = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: this.#appId, exp: issuedAt + 120, iat: issuedAt })}`;
    return `${content}.${sign('RSA-SHA256', Buffer.from(content), this.#key).toString('base64url')}`;
  }
}

function enterpriseUrl(text: string): string {
  const url = parseUrl(text);
  let path = url.path.endsWith('/') ? url.path : `${url.path}/`;
  const isApiHost = url.host.startsWith('api.') || url.host.includes('.api.');
  if (!path.endsWith('/api/v3/') && !isApiHost) path += 'api/v3/';
  return formatUrl({ ...url, path, rawPath: '' });
}

function readKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === 'rsa') return key;
  } catch (error) {
    throw new ArgoError(
      'CONFIG_INVALID',
      'could not parse private key: invalid key: Key must be a PEM encoded PKCS1 or PKCS8 key',
      {
        cause: error,
      },
    );
  }
  throw new ArgoError('CONFIG_INVALID', 'could not parse private key: key is not a valid RSA private key');
}

/** Ids can be numbers or texts in any notation for numbers of Go. */
function toInt64(value: unknown): string {
  if (value === undefined || value === null) return '0';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return String(BigInt(Math.trunc(value)));
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string') {
    const parsed = parseInt64(value.replace(/\.0+$/, ''), 0);
    if (!parsed.error) return String(parsed.value);
    throw new ArgoError('CONFIG_INVALID', `unable to cast ${quote(value)} of type string to int64`);
  }
  throw new ArgoError('CONFIG_INVALID', 'unable to cast the id to int64');
}
