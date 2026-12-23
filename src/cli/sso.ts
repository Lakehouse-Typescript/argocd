/** Single sign-on in the browser of the user, and the renewal of its tokens. */
import { randomBytes, randomInt } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { sleep } from '../async.ts';
import { type SendRequest, sendFollowingRedirects } from '../auth/http-client.ts';
import {
  authorizationUrl,
  challengeParameters,
  type OAuthFlow,
  type OAuthToken,
  TokenClient,
} from '../auth/oauth2.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { htmlEscape } from '../gotemplate/builtins.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getArray, getString, parseJson, stringifyJson } from '../json/index.ts';
import type { messages } from '../rpc/index.ts';
import type { Cli } from './cli.ts';
import { type ApiClient, parseHeaders } from './client.ts';
import { FatalError } from './exit.ts';
import { createSender } from './http.ts';
import { type LocalConfig, writeLocalConfig } from './local-config.ts';
import { claimsOf, isCurrent } from './session.ts';

/** Tokens of a login. */
export interface LoginTokens {
  readonly token: string;
  /** Empty when the provider gives none. */
  readonly refreshToken: string;
}

/** How the user goes through the login. */
export interface SsoOptions {
  /** Scheme, host and port that the browser is sent to afterwards, instead of the local server. */
  readonly callback: string;
  readonly port: number;
  readonly opensBrowser: boolean;
}

/** What the provider says about itself. */
interface Provider {
  readonly flow: Omit<OAuthFlow, 'redirectUrl'>;
  readonly responseTypes: readonly string[];
}

const DEFAULT_SCOPES = ['openid', 'profile', 'email', 'groups'];
const DEX_CLIENT = 'argo-cd-cli';
/** Adds the ID of the user at the provider behind Dex to the token. */
const DEX_SCOPE = 'federated:id';

/** Finds the provider in the settings of the server and asks it for its addresses. */
async function findProvider(
  send: SendRequest,
  settings: messages.Settings,
  address: string,
): Promise<Provider> {
  const { oidcConfig, dexConfig } = settings;
  let issuer: string;
  let id: string;
  let scopes: readonly string[];
  if (oidcConfig?.issuer) {
    issuer = oidcConfig.issuer;
    id = oidcConfig.cliClientID || (oidcConfig.clientID ?? '');
    scopes = oidcConfig.scopes?.length ? oidcConfig.scopes : DEFAULT_SCOPES;
  } else if (dexConfig?.connectors?.length) {
    issuer = `${settings.url ?? ''}/api/dex`;
    id = DEX_CLIENT;
    scopes = [...DEFAULT_SCOPES, DEX_SCOPE];
  } else throw new ArgoError('FAILED_PRECONDITION', `${address} is not configured with SSO`);
  const document = await discover(send, issuer);
  const supported = getArray(document, 'scopes_supported');
  const isOffline = supported.length === 0 || supported.includes('offline_access');
  return {
    flow: {
      client: { id, secret: '' },
      scopes: isOffline ? [...scopes, 'offline_access'] : scopes,
      authorizationEndpoint: getString(document, 'authorization_endpoint'),
      tokenEndpoint: getString(document, 'token_endpoint'),
    },
    responseTypes: getArray(document, 'response_types_supported').map(String),
  };
}

async function discover(send: SendRequest, issuer: string): Promise<unknown> {
  const failed = (reason: string, cause?: unknown): ArgoError =>
    new ArgoError('UNAVAILABLE', `failed to query provider ${quote(issuer)}: ${reason}`, { cause });
  let document: unknown;
  try {
    const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    const response = await sendFollowingRedirects(send, { method: 'GET', url });
    if (response.status !== 200)
      throw new ArgoError('UNAVAILABLE', `${response.statusText}: ${response.body.slice(0, 2048)}`);
    document = parseJson(response.body);
  } catch (error) {
    throw failed(errorMessage(error), error);
  }
  const found = getString(document, 'issuer');
  if (found !== issuer)
    throw failed(
      `oidc: issuer URL provided to client (${quote(issuer)}) did not match the issuer URL returned by provider (${quote(found)})`,
    );
  return document;
}

/** Sends requests to the provider with the headers and the certificates for the server, which may contain Dex. */
function senderFor(cli: Cli, { target }: ApiClient): SendRequest {
  const send = createSender(cli, target.tls ?? { isInsecure: target.isInsecure });
  const headers = Object.fromEntries(
    [...parseHeaders(cli.options.header)].map(([name, values]) => [name, values.join(', ')]),
  );
  return (request) => send({ ...request, headers: { ...headers, ...request.headers } });
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const randomLetters = (length: number): string =>
  Array.from({ length }, () => LETTERS[randomInt(LETTERS.length)]).join('');

/** Lets the user log in with a browser and waits for the result. */
export async function ssoLogin(cli: Cli, client: ApiClient, options: SsoOptions): Promise<LoginTokens> {
  const send = senderFor(cli, client);
  const settings = await client.service('cluster.SettingsService').get({}, { signal: cli.signal });
  const { flow, responseTypes } = await findProvider(send, settings, client.target.address);
  const login = new BrowserLogin(cli, new TokenClient(send), {
    ...flow,
    redirectUrl: `${options.callback || `http://localhost:${options.port}`}/auth/callback`,
  });
  const isCode = responseTypes.includes('code');
  const url = login.url(isCode, moreParameters(settings));
  cli.printLine(`Performing ${isCode ? 'authorization_code' : 'implicit'} flow login: ${url}`);
  const server = await login.listen(options.port);
  try {
    if (options.opensBrowser) {
      cli.printLine('Opening system default browser for authentication');
      await cli.io.openBrowser(url);
    } else
      cli.printLine(`To authenticate, copy-and-paste the following URL into your preferred browser: ${url}`);
    const tokens = await server.tokens;
    cli.printLine('Authentication successful');
    return tokens;
  } finally {
    await server[Symbol.asyncDispose]();
  }
}

function moreParameters({ oidcConfig, dexConfig }: messages.Settings): Record<string, string> {
  const claims = oidcConfig?.idTokenClaims ?? {};
  const connector = dexConfig?.dexAuthConnectorID ?? '';
  return {
    access_type: 'offline',
    ...(Object.keys(claims).length > 0 && { claims: stringifyJson({ id_token: claims }) }),
    ...(connector !== '' && { connector_id: connector }),
  };
}

const SUCCESS_PAGE = `
		<div style="height:100px; width:100%!; display:flex; flex-direction: column; justify-content: center; align-items:center; background-color:#2ecc71; color:white; font-size:22"><div>Authentication successful!</div></div>
		<p style="margin-top:20px; font-size:18; text-align:center">Authentication was successful, you can now return to CLI. This page will close automatically</p>
		<script>window.onload=function(){setTimeout(this.close, 4000)}</script>
		`;
/** In the implicit flow the token is in the fragment, which only the page itself can see. */
const FRAGMENT_PAGE = '<script>window.location.search = window.location.hash.substring(1)</script>';

/** A listening server and what comes out of the login. */
interface LoginServer extends AsyncDisposable {
  readonly tokens: Promise<LoginTokens>;
}

/** One login: a web server on this computer waits until the provider sends the browser back. */
class BrowserLogin {
  readonly #cli: Cli;
  readonly #client: TokenClient;
  readonly #flow: OAuthFlow;
  readonly #state = randomLetters(24);
  readonly #verifier = randomBytes(32).toString('base64url');
  readonly #tokens: Promise<LoginTokens>;
  #succeed: (tokens: LoginTokens) => void = () => {};
  #giveUp: (reason: FatalError) => void = () => {};
  #requests = 0;

  constructor(cli: Cli, client: TokenClient, flow: OAuthFlow) {
    this.#cli = cli;
    this.#client = client;
    this.#flow = flow;
    this.#tokens = new Promise((resolve, reject) => {
      this.#succeed = resolve;
      this.#giveUp = reject;
    });
    // It may fail before anybody waits for it.
    this.#tokens.catch(() => {});
  }

  /** The address of the login page of the provider. */
  url(isCode: boolean, more: Record<string, string>): string {
    const kind = isCode
      ? challengeParameters(this.#verifier)
      : { response_type: 'id_token', nonce: randomLetters(24) };
    return authorizationUrl(this.#flow, this.#state, { ...more, ...kind });
  }

  async listen(port: number): Promise<LoginServer> {
    const server = createServer((request, response) => {
      this.#answer(request, response).catch((error: unknown) => this.#fail(response, errorMessage(error)));
    });
    try {
      await listen(server, port);
    } catch (error) {
      const reason = errorMessage(error).replace(
        /^listen EADDRINUSE.*/,
        `listen tcp 127.0.0.1:${port}: bind: address already in use`,
      );
      this.#cli.fatal(`Temporary HTTP server failed: ${reason}`);
    }
    const onAbort = (): void => this.#giveUp(new FatalError('context canceled'));
    this.#cli.signal.addEventListener('abort', onAbort, { once: true });
    return {
      tokens: this.#tokens,
      [Symbol.asyncDispose]: async () => {
        this.#cli.signal.removeEventListener('abort', onAbort);
        const closed = new Promise((resolve) => server.close(resolve));
        // The browser gets a moment to load the last page.
        await Promise.race([closed, sleep(1000)]);
        server.closeAllConnections();
      },
    };
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/auth/callback') {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 page not found\n');
      return;
    }
    const form = url.searchParams;
    const error = form.get('error') ?? '';
    if (error !== '') return this.#fail(response, `${error}: ${form.get('error_description') ?? ''}`);
    // Keeps a browser from going around in circles.
    if (++this.#requests > 2)
      return this.#fail(response, 'Unable to complete login flow: too many redirects');
    if (form.size === 0) return sendPage(response, FRAGMENT_PAGE);
    if (form.get('state') !== this.#state) return this.#fail(response, 'Unknown state nonce');
    const tokens = await this.#tokensFrom(form);
    sendPage(response, SUCCESS_PAGE);
    this.#succeed(tokens);
  }

  async #tokensFrom(form: URLSearchParams): Promise<LoginTokens> {
    const token = form.get('id_token') ?? '';
    if (token !== '') return { token, refreshToken: '' };
    const code = form.get('code') ?? '';
    if (code === '')
      throw new ArgoError('INVALID_ARGUMENT', `no code in request: ${[...form.keys()].join(', ')}`);
    const answer = await this.#client.exchange(this.#flow, code, { code_verifier: this.#verifier });
    return { token: idTokenOf(answer), refreshToken: answer.refreshToken };
  }

  #fail(response: ServerResponse, message: string): void {
    response
      .writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' })
      .end(`${htmlEscape(message)}\n`);
    this.#giveUp(new FatalError(message));
  }
}

function sendPage(response: ServerResponse, page: string): void {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }).end(page);
}

/** Listens on this computer only. */
function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, 'localhost', resolve);
  });
}

function idTokenOf({ idToken }: OAuthToken): string {
  if (idToken === undefined) throw new ArgoError('UNAUTHENTICATED', 'no id_token in token response');
  return idToken;
}

/** Gets a new token for a context whose token is no longer valid, and saves it. `undefined` when it is valid. */
export async function refreshedToken(
  cli: Cli,
  client: ApiClient,
  config: LocalConfig,
  contextName: string,
): Promise<string | undefined> {
  const { user, name } = config.resolve(contextName);
  if (isCurrent(claimsOf(user['auth-token'] ?? ''))) return undefined;
  cli.log.debug('Auth token no longer valid. Refreshing');
  const send = senderFor(cli, client);
  const settings = await client.service('cluster.SettingsService').get({}, { signal: cli.signal });
  const { flow } = await findProvider(send, settings, client.target.address);
  const answer = await new TokenClient(send).refresh(
    { ...flow, redirectUrl: '' },
    user['refresh-token'] ?? '',
  );
  const token = idTokenOf(answer);
  config.setUser({ name, 'auth-token': token, 'refresh-token': answer.refreshToken });
  await writeLocalConfig(config, cli.options.config);
  return token;
}
