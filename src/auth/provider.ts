/** An OpenID Connect provider: its endpoints and keys, and the check of tokens that it issued. */
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { type Logger, silentLogger } from '../log.ts';
import { decodeJson, list, type Shape, strictText, struct } from '../settings/go-decode.ts';
import type { ServerSettings } from '../settings/server-settings.ts';
import { type ProviderResponse, type SendRequest, sendFollowingRedirects } from './http-client.ts';
import { audienceOf, checkClaims, invalid, TokenExpiredError, type VerifiedToken, wrap } from './id-token.ts';
import { hasSigned, isSupportedAlgorithm, parseKeySet, type VerificationKey } from './keys.ts';
import { parseSigned, type SignedToken } from './signed-token.ts';

/** What a provider says about itself. */
export interface ProviderMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly responseTypes: readonly string[];
}

/** The settings that decide whom tokens may be meant for. */
export type AudienceSettings = Pick<ServerSettings, 'oauth2AllowedAudiences' | 'oidcConfig'>;

const DISCOVERY = struct('oidc.providerJSON', {
  issuer: strictText,
  authorization_endpoint: strictText,
  token_endpoint: strictText,
  device_authorization_endpoint: strictText,
  jwks_uri: strictText,
  userinfo_endpoint: strictText,
  id_token_signing_alg_values_supported: list(strictText),
});

const CONFIGURATION = struct('oidc.OIDCConfiguration', {
  scopes_supported: list(strictText),
  response_types_supported: list(strictText),
  grant_types_supported: list(strictText),
});

function decodeResponse<T>({ contentType, body }: ProviderResponse, shape: Shape<T>): T | undefined {
  try {
    return decodeJson(body, shape);
  } catch (error) {
    const isJson = /^\s*application\/json\s*(?:;|$)/i.test(contentType);
    throw invalid(
      isJson
        ? `got Content-Type = application/json, but could not unmarshal as JSON: ${errorMessage(error)}`
        : `expected Content-Type = application/json, got ${quote(contentType)}: ${errorMessage(error)}`,
    );
  }
}

/** Stops waiting on abort. The work goes on, as others may wait for it too, and has its own time limit. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void =>
      reject(new ArgoError('ABORTED', 'context canceled', { cause: signal.reason }));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Runs work once for all that ask for it at the same time. */
class Shared<T> {
  #running: Promise<T> | undefined;

  run(work: () => Promise<T>): Promise<T> {
    this.#running ??= work().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }
}

/** The signing keys. Unknown ones make it ask the provider again, as providers change their keys now and then. */
class RemoteKeys {
  readonly #url: string;
  readonly #send: SendRequest;
  readonly #update = new Shared<VerificationKey[]>();
  #keys: readonly VerificationKey[] = [];

  constructor(url: string, send: SendRequest) {
    this.#url = url;
    this.#send = send;
  }

  /** Throws unless one of the keys made the signature. */
  async check(token: SignedToken): Promise<void> {
    const { keyId, isCritical, algorithm, signedText, signature } = token;
    const isSigner = (key: VerificationKey): boolean =>
      !isCritical && (keyId === '' || key.id === keyId) && hasSigned(key, algorithm, signedText, signature);
    if (this.#keys.some(isSigner)) return;
    let keys: VerificationKey[];
    try {
      keys = await this.#update.run(() => this.#fetch());
    } catch (error) {
      throw wrap('fetching keys', error, ' ');
    }
    if (!keys.some(isSigner)) throw invalid('failed to verify id token signature');
  }

  async #fetch(): Promise<VerificationKey[]> {
    let response: ProviderResponse;
    try {
      const request = { method: 'GET', url: this.#url, headers: { 'Cache-Control': 'no-cache' } } as const;
      response = await sendFollowingRedirects(this.#send, request);
    } catch (error) {
      throw wrap('oidc: get keys failed', error, ' ');
    }
    const { statusText, status, body } = response;
    if (status !== 200) throw invalid(`oidc: get keys failed: ${statusText} ${shorten(body)}`);
    try {
      this.#keys = decodeResponse(response, { ...KEY_SET, read: () => parseKeySet(body) }) ?? [];
    } catch (error) {
      throw invalid(`oidc: failed to decode keys: ${errorMessage(error)} ${shorten(body)}`, error);
    }
    return [...this.#keys];
  }
}

const KEY_SET: Shape<VerificationKey[]> = { type: 'oidc.jwkJSON', zero: [], read: () => [] };

/** Answers in errors help to find the problem, but they may be whole web pages. */
const shorten = (text: string): string => (text.length > 2048 ? `${text.slice(0, 2048)}…` : text);

interface Discovered {
  readonly metadata: ProviderMetadata;
  readonly algorithms: readonly string[];
  readonly keys: RemoteKeys;
}

/** Options of {@link OidcProvider}. */
export interface ProviderOptions {
  readonly send: SendRequest;
  readonly logger?: Logger;
}

/**
 * Checks tokens of one provider. It asks the provider for its configuration when that is needed for the first time,
 * because with the bundled Dex the provider is behind the server itself.
 */
export class OidcProvider {
  readonly issuerUrl: string;
  readonly #send: SendRequest;
  readonly #logger: Logger;
  readonly #discovery = new Shared<Discovered>();
  #discovered: Discovered | undefined;

  constructor(issuerUrl: string, { send, logger = silentLogger }: ProviderOptions) {
    this.issuerUrl = issuerUrl;
    this.#send = send;
    this.#logger = logger;
  }

  /** The configuration of the provider. */
  async getMetadata(): Promise<ProviderMetadata> {
    return (await this.#getDiscovered()).metadata;
  }

  async #getDiscovered(): Promise<Discovered> {
    this.#discovered ??= await this.#discover();
    return this.#discovered;
  }

  #discover(): Promise<Discovered> {
    return this.#discovery.run(async () => {
      this.#logger.info(`Initializing OIDC provider (issuer: ${this.issuerUrl})`);
      try {
        return await this.#query();
      } catch (error) {
        throw wrap(`failed to query provider ${quote(this.issuerUrl)}`, error);
      }
    });
  }

  async #query(): Promise<Discovered> {
    const url = `${this.issuerUrl.replace(/\/$/, '')}/.well-known/openid-configuration`;
    if (!URL.canParse(url)) throw new ArgoError('INVALID_ARGUMENT', `Get ${quote(url)}: invalid URL`);
    const response = await sendFollowingRedirects(this.#send, { method: 'GET', url });
    if (response.status !== 200) throw invalid(`${response.statusText}: ${shorten(response.body)}`);
    let found: NonNullable<ReturnType<typeof DISCOVERY.read>>;
    try {
      found = decodeResponse(response, DISCOVERY) ?? {};
    } catch (error) {
      throw invalid(`oidc: failed to decode provider discovery object: ${errorMessage(error)}`, error);
    }
    const issuer = found.issuer ?? '';
    if (issuer !== this.issuerUrl)
      throw invalid(
        `oidc: issuer URL provided to client (${quote(this.issuerUrl)}) did not match the issuer URL returned by provider (${quote(issuer)})`,
      );
    const configuration = decodeResponse(response, CONFIGURATION) ?? {};
    this.#logger.info(`OIDC supported scopes: [${(configuration.scopes_supported ?? []).join(' ')}]`);
    const algorithms = (found.id_token_signing_alg_values_supported ?? []).filter(isSupportedAlgorithm);
    return {
      metadata: {
        issuer,
        authorizationEndpoint: found.authorization_endpoint ?? '',
        tokenEndpoint: found.token_endpoint ?? '',
        responseTypes: configuration.response_types_supported ?? [],
      },
      algorithms: algorithms.length > 0 ? algorithms : ['RS256'],
      keys: new RemoteKeys(found.jwks_uri ?? '', this.#send),
    };
  }

  /**
   * Checks signature, issuer, audience and time of a token. Throws a {@link TokenExpiredError} when only its time is
   * over, and an error with the message of the original for every other problem.
   */
  async verify(token: string, settings: AudienceSettings, signal?: AbortSignal): Promise<VerifiedToken> {
    return abortable(this.#verifyAudience(token, settings), signal);
  }

  async #verifyAudience(token: string, settings: AudienceSettings): Promise<VerifiedToken> {
    if (audienceOf(token) === undefined) {
      if (settings.oidcConfig?.skipAudienceCheckWhenTokenHasNoAudience === true)
        return this.#verifyFor(undefined, token).catch(failed);
      return this.#verifyFor('', token).catch(failed);
    }
    const allowed = settings.oauth2AllowedAudiences;
    if (allowed.length === 0)
      throw invalid('token has an audience claim, but no allowed audiences are configured');
    const problems: string[] = [];
    for (const candidate of allowed) {
      try {
        return await this.#verifyFor(candidate, token);
      } catch (error) {
        // The expiry comes after all other checks, so another audience would not help. After problems with other
        // audiences the original reports only those.
        if (error instanceof TokenExpiredError) {
          if (problems.length === 0) return failed(error);
          break;
        }
        problems.push(`error for aud ${quote(candidate)}: ${errorMessage(error)}`);
      }
    }
    return failed(invalid(`token verification failed for all audiences: ${problems.join(', ')}`));
  }

  /** @param audience `undefined` does not look at the audience. */
  async #verifyFor(audience: string | undefined, token: string): Promise<VerifiedToken> {
    const discovered = await this.#getDiscovered();
    try {
      return await verifyWith(discovered, audience, token);
    } catch (error) {
      if (!(error instanceof SignatureError)) throw error;
      // Dex does not keep its keys, so it has others and maybe another address of them after a restart.
      let latest: Discovered;
      try {
        latest = await this.#discover();
      } catch {
        throw error;
      }
      const verified = await verifyWith(latest, audience, token);
      this.#logger.info('New OIDC settings detected');
      this.#discovered = latest;
      return verified;
    }
  }
}

const failed = (error: unknown): never => {
  throw wrap('failed to verify provider token', error);
};

class SignatureError extends ArgoError {
  constructor(cause: unknown) {
    super('UNAUTHENTICATED', `failed to verify signature: ${errorMessage(cause)}`, { cause });
  }
}

async function verifyWith(
  { metadata, algorithms, keys }: Discovered,
  audience: string | undefined,
  text: string,
): Promise<VerifiedToken> {
  let token: SignedToken;
  try {
    token = parseSigned(text, algorithms);
  } catch (error) {
    throw wrap('oidc: malformed jwt', error);
  }
  try {
    await keys.check(token);
  } catch (error) {
    throw new SignatureError(error);
  }
  return checkClaims(token.payload, metadata.issuer, audience);
}
