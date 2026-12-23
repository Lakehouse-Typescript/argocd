/** The authorization code flow of OAuth 2, as the Go library that the original uses does it. */
import { createHash, randomBytes } from 'node:crypto';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { queryEscape } from '../gotemplate/url.ts';
import { compareStrings, isObject, type JsonObject, own, parseJson } from '../json/index.ts';
import { decodeJson, type Shape, strictText, struct } from '../settings/go-decode.ts';
import { type ProviderResponse, type SendRequest, sendFollowingRedirects } from './http-client.ts';

/** Parameters of a URL or form. */
export type Parameters = Readonly<Record<string, string>>;

/** Tokens that a provider gave out. */
export interface OAuthToken {
  readonly accessToken: string;
  readonly tokenType: string;
  /** Empty when the provider gives none. */
  readonly refreshToken: string;
  /** When the access token ends; `undefined` when the provider does not say. */
  readonly expiry: Date | undefined;
  /** Seconds, as the provider said; 0 when it did not. */
  readonly expiresIn: number;
  /** The ID token, if there is one. */
  readonly idToken: string | undefined;
}

/** How the server is known at the provider. */
export interface OAuthClient {
  readonly id: string;
  readonly secret: string;
}

/** Where a flow goes. */
export interface OAuthFlow {
  readonly client: OAuthClient;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  /** Where the provider sends the user afterwards. */
  readonly redirectUrl: string;
  readonly scopes: readonly string[];
}

/** Writes parameters sorted by name, like `url.Values.Encode` in Go. */
const encodeParameters = (parameters: Parameters): string =>
  Object.keys(parameters)
    .sort(compareStrings)
    .map((name) => `${queryEscape(name)}=${queryEscape(parameters[name] ?? '')}`)
    .join('&');

/** The URL of the login page of the provider. */
export function authorizationUrl(flow: OAuthFlow, state: string, more: Parameters = {}): string {
  const { authorizationEndpoint: endpoint, client, redirectUrl, scopes } = flow;
  const parameters = {
    response_type: 'code',
    client_id: client.id,
    ...(redirectUrl !== '' && { redirect_uri: redirectUrl }),
    ...(scopes.length > 0 && { scope: scopes.join(' ') }),
    ...(state !== '' && { state }),
    ...more,
  };
  return `${endpoint}${endpoint.includes('?') ? '&' : '?'}${encodeParameters(parameters)}`;
}

/** A new secret for Proof Key for Code Exchange. */
export const createVerifier = (): string => randomBytes(32).toString('base64url');

/** The parameters that announce a verifier without telling it. */
export const challengeParameters = (verifier: string): Parameters => ({
  code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
});

const MAX_EXPIRES_IN = 2 ** 31 - 1;

/** A whole number, or a text with one as PayPal sends it. */
const SECONDS: Shape<number> = {
  type: 'json.Number',
  zero: 0,
  read(value, path, decoder) {
    if (typeof value !== 'bigint' && !Number.isInteger(value) && !/^-?\d+$/.test(String(value)))
      throw decoder.mismatch(value, path, this.type);
    return Math.min(Number(value), MAX_EXPIRES_IN);
  },
};

const TOKEN = struct('internal.tokenJSON', {
  access_token: strictText,
  token_type: strictText,
  refresh_token: strictText,
  expires_in: SECONDS,
  error: strictText,
  error_description: strictText,
  error_uri: strictText,
});

/** Longest answer that is read. */
const MAX_ANSWER = 1024 * 1024;

/** Gets tokens from a provider. It finds out how the provider wants to get the secret of the client. */
export class TokenClient {
  readonly #send: SendRequest;
  /** Endpoints by whether they want the secret in the form instead of in a header. */
  readonly #secretInForm = new Map<string, boolean>();

  constructor(send: SendRequest) {
    this.#send = send;
  }

  /** Changes the code that the provider sent with the user into tokens. Throws UNAUTHENTICATED. */
  exchange(flow: OAuthFlow, code: string, more: Parameters = {}): Promise<OAuthToken> {
    const redirect = flow.redirectUrl === '' ? {} : { redirect_uri: flow.redirectUrl };
    return this.#request(flow, { grant_type: 'authorization_code', code, ...redirect, ...more });
  }

  /** Gets new tokens for a session. Throws UNAUTHENTICATED. */
  async refresh(flow: OAuthFlow, refreshToken: string): Promise<OAuthToken> {
    if (refreshToken === '') throw failure('oauth2: token expired and refresh token is not set');
    const token = await this.#request(flow, { grant_type: 'refresh_token', refresh_token: refreshToken });
    // Many providers only send a refresh token when it has changed.
    return { ...token, refreshToken: token.refreshToken || refreshToken };
  }

  async #request({ client, tokenEndpoint }: OAuthFlow, form: Parameters): Promise<OAuthToken> {
    const key = JSON.stringify([tokenEndpoint, client.id]);
    const known = this.#secretInForm.get(key);
    if (known !== undefined) return this.#attempt(client, tokenEndpoint, form, known);
    let token: OAuthToken;
    let inForm = false;
    try {
      token = await this.#attempt(client, tokenEndpoint, form, inForm);
    } catch {
      // There is no reliable sign of the wrong way to log in, so any failure leads to the other one.
      inForm = true;
      token = await this.#attempt(client, tokenEndpoint, form, inForm);
    }
    this.#secretInForm.set(key, inForm);
    return token;
  }

  async #attempt(
    { id, secret }: OAuthClient,
    url: string,
    form: Parameters,
    inForm: boolean,
  ): Promise<OAuthToken> {
    const login = Buffer.from(`${queryEscape(id)}:${queryEscape(secret)}`).toString('base64');
    const credentials = {
      ...(id !== '' && { client_id: id }),
      ...(secret !== '' && { client_secret: secret }),
    };
    const response = await sendFollowingRedirects(this.#send, {
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(!inForm && { Authorization: `Basic ${login}` }),
      },
      body: encodeParameters(inForm ? { ...form, ...credentials } : form),
    });
    return readToken(response);
  }
}

const failure = (message: string): ArgoError => new ArgoError('UNAUTHENTICATED', message);

function readToken(response: ProviderResponse): OAuthToken {
  const { status, statusText } = response;
  const body = response.body.slice(0, MAX_ANSWER);
  const isFailure = status < 200 || status > 299;
  const refused = (): ArgoError => failure(`oauth2: cannot fetch token: ${statusText}\nResponse: ${body}`);
  let fields: Partial<Record<keyof typeof EMPTY, string>> & { expires_in?: number };
  let idToken: unknown;
  let lifetime: number;
  if (isForm(response.contentType)) {
    const form = new URLSearchParams(body);
    fields = Object.fromEntries(Object.keys(EMPTY).map((name) => [name, form.get(name) ?? '']));
    lifetime = Number(/^[+-]?\d+$/.exec(form.get('expires_in') ?? '')?.[0] ?? 0);
    idToken = form.get('id_token') ?? '';
  } else {
    try {
      fields = decodeJson(body, TOKEN) ?? {};
    } catch (error) {
      if (isFailure) throw refused();
      throw failure(`oauth2: cannot parse json: ${(error as Error).message}`);
    }
    lifetime = fields.expires_in ?? 0;
    idToken = own(asObject(parseJson(body)), 'id_token');
  }
  const { error = '', error_description: description = '', error_uri: uri = '' } = fields;
  if (error !== '') {
    const details = [error, description, uri].filter((text, index) => index === 0 || text !== '');
    throw failure(`oauth2: ${details.map((text) => quote(text)).join(' ')}`);
  }
  if (isFailure) throw refused();
  const { access_token: accessToken = '' } = fields;
  if (accessToken === '') throw failure('oauth2: server response missing access_token');
  return {
    accessToken,
    tokenType: fields.token_type ?? '',
    refreshToken: fields.refresh_token ?? '',
    expiry: lifetime === 0 ? undefined : new Date(Date.now() + lifetime * 1000),
    expiresIn: fields.expires_in ?? 0,
    idToken: typeof idToken === 'string' ? idToken : undefined,
  };
}

const EMPTY = {
  access_token: '',
  token_type: '',
  refresh_token: '',
  error: '',
  error_description: '',
  error_uri: '',
};

const asObject = (value: unknown): JsonObject => (isObject(value) ? value : {});

const isForm = (contentType: string): boolean =>
  /^\s*(?:application\/x-www-form-urlencoded|text\/plain)\s*(?:;|$)/i.test(contentType);
