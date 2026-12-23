/** Plays logins and requests with our server code and with that of the original, and compares what comes out. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { mock } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { askOracle, type OracleAnswer } from '../../scripts/oracle.ts';
import type { AppProject } from '../../src/api/types.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { type Claims, stringClaim } from '../../src/auth/claims.ts';
import { cookiesOf } from '../../src/auth/cookies.ts';
import { decrypt, encrypt } from '../../src/auth/crypto.ts';
import { type DexConnection, dexClientOptions } from '../../src/auth/dex.ts';
import type { SendRequest } from '../../src/auth/http-client.ts';
import { parseUnverified, signToken } from '../../src/auth/jwt.ts';
import { OidcProvider } from '../../src/auth/provider.ts';
import { SessionManager } from '../../src/auth/session-manager.ts';
import { SsoClient } from '../../src/auth/sso.ts';
import { MemoryTokenStorage } from '../../src/auth/token-storage.ts';
import { ArgoError, errorMessage } from '../../src/errors.ts';
import { isObject, type JsonObject, parseJson } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import type { ServerSettings } from '../../src/settings/server-settings.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { FakeSource, objectsOf, type World } from '../settings/fake-source.ts';
import type { Script, ScriptedAnswer } from './test-provider.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'auth');

/** One thing that happens, in the notation of the Go oracle. */
export interface Step {
  readonly Op:
    | 'login'
    | 'callback'
    | 'groups'
    | 'refresh'
    | 'verify'
    | 'check'
    | 'authenticate'
    | 'password'
    | 'create'
    | 'revoke'
    | 'cache';
  readonly Method?: string;
  readonly Host?: string;
  readonly Target?: string;
  readonly Body?: string;
  readonly Headers?: Record<string, string>;
  readonly Claims?: JsonObject;
  readonly Token?: string;
  readonly Authorization?: string[];
  readonly Cookie?: string;
  readonly Username?: string;
  readonly Password?: string;
  readonly Subject?: string;
  readonly ID?: string;
  readonly Seconds?: number;
  readonly Key?: string;
  readonly Value?: string;
}

/** A server with its settings and provider, and what happens to it. */
export interface Scenario {
  readonly World: World;
  readonly Projects?: AppProject[];
  readonly HTTP?: Script;
  readonly Dex?: { readonly Address: string; readonly TLS: boolean };
  readonly BaseHRef: string;
  readonly Steps: Step[];
}

interface SentRequest {
  readonly Method: string;
  readonly URL: string;
  readonly Authorization: string;
  readonly ContentType: string;
  readonly Body: string;
}

/** What a step did, with the random and secret parts still in it. */
interface StepAnswer {
  Status?: number;
  Headers?: Record<string, string[]>;
  Body?: string;
  Error?: string;
  Claims?: unknown;
  Token?: string;
  Requests?: SentRequest[];
  Cache?: Record<string, { Value: string; TTLMs: number } | null>;
  Now?: number;
}

/**
 * Inputs with the answers of the original. Signatures differ each time they are made, so unlike elsewhere the
 * recording has the inputs too, and `make` only runs to record or with a seed.
 */
export async function recorded<T>(
  name: string,
  op: string,
  make: () => T[] | Promise<T[]>,
): Promise<{ input: T; answer: OracleAnswer }[]> {
  const file = join(FIXTURES, `${name}.json.gz`);
  if (!process.env.SEED && !process.env.RECORD) {
    if (!existsSync(file)) throw new Error(`missing fixture ${file}: run the test with RECORD=1`);
    return parseJson(gunzipSync(readFileSync(file)).toString('utf8')) as { input: T; answer: OracleAnswer }[];
  }
  const inputs = await make();
  const [all] = askOracle([{ op: 'many', p: { Op: op, Items: inputs } }], ORACLE);
  const answers = (all?.result ?? []) as OracleAnswer[];
  assert.equal(answers.length, inputs.length);
  const pairs = inputs.map((input, index) => ({ input, answer: answers[index] ?? {} }));
  if (process.env.RECORD) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, gzipSync(JSON.stringify(pairs), { level: 9 }));
  }
  return pairs;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

/** Sends one request through a real connection to a handler. */
async function throughHttp(
  step: Step,
  target: string,
  body: string,
  headers: IncomingHttpHeaders,
  handler: Handler,
) {
  const server = createServer((request, response) => {
    handler(request, response).catch((error) => response.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise<StepAnswer>((resolve, reject) => {
      const request = httpRequest({
        port,
        host: '127.0.0.1',
        method: step.Method,
        path: target,
        headers: { ...headers, Host: step.Host },
        agent: false,
      });
      request.on('error', reject);
      request.on('response', (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            Status: response.statusCode ?? 0,
            Headers: Object.fromEntries(
              Object.entries(response.headersDistinct).map(([name, values]) => [name, values ?? []]),
            ),
            Body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
      request.end(body);
    });
  } finally {
    server.close();
  }
}

/** Our server with a scripted provider. */
class OurWorld {
  readonly settings: ServerSettings;
  readonly #sessions: SessionManager;
  readonly #sso: SsoClient | undefined;
  readonly #provider: OidcProvider;
  readonly #authenticator: Authenticator;
  readonly #script: Map<string, ScriptedAnswer[]>;
  readonly #cache = new Map<string, string>();
  #written: NonNullable<StepAnswer['Cache']> = {};
  #sent: SentRequest[] = [];
  #state = '';
  #stateCookie = '';
  #token = '';

  constructor(manager: SettingsManager, scenario: Scenario) {
    this.settings = manager.getSettings();
    this.#script = new Map(Object.entries(structuredClone(scenario.HTTP ?? {})));
    const { Dex } = scenario;
    const dex: DexConnection | undefined = Dex && { address: Dex.Address, ...(Dex.TLS && { tls: {} }) };
    const usesDex = this.settings.oidcConfigRaw === '' && dex !== undefined;
    const send = usesDex ? this.#toDex(dex) : this.#send;
    const projects = new Map((scenario.Projects ?? []).map((project) => [project.metadata.name, project]));
    this.#provider = new OidcProvider(this.settings.issuerUrl, { send: this.#send });
    this.#sessions = new SessionManager({
      settings: manager,
      getProject: (name) => projects.get(name),
      storage: new MemoryTokenStorage(),
      getProvider: () => (this.settings.isSsoConfigured ? this.#sso?.provider : undefined),
      sleep: async () => undefined,
      env: {},
    });
    if (this.settings.isSsoConfigured)
      this.#sso = new SsoClient({
        settings: this.settings,
        baseHref: scenario.BaseHRef,
        cache: {
          get: async (key) => this.#cache.get(key),
          set: async (key, value, ttlMs) => {
            this.#cache.set(key, value);
            this.#written[key] = { Value: value, TTLMs: ttlMs };
          },
          delete: async (key) => {
            this.#cache.delete(key);
            this.#written[key] = null;
          },
        },
        send,
        env: {},
      });
    this.#authenticator = new Authenticator({
      sessions: this.#sessions,
      getSso: () => this.#sso,
      isAnonymousAllowed: () => false,
    });
  }

  #toDex(dex: DexConnection): SendRequest {
    const { server } = dexClientOptions(dex);
    return (request) => {
      const url = new URL(request.url);
      if (server) [url.protocol, url.host] = [server.protocol, server.host];
      return this.#send({ ...request, url: url.href });
    };
  }

  #send: SendRequest = async ({ method, url, headers = {}, body = '' }) => {
    this.#sent.push({
      Method: method,
      URL: url,
      Authorization: headers['Authorization'] ?? '',
      ContentType: headers['Content-Type'] ?? '',
      Body: body,
    });
    const answers = this.#script.get(`${method} ${url}`) ?? [];
    const answer = (answers.length > 1 ? answers.shift() : answers[0]) ?? {
      Status: 404,
      Body: 'not found\n',
    };
    const find = (name: string): string | undefined => answer.Headers?.[name];
    return {
      status: answer.Status,
      statusText: `${answer.Status} ${STATUS_CODES[answer.Status] ?? ''}`,
      contentType: find('Content-Type') ?? 'text/plain; charset=utf-8',
      location: find('Location'),
      body: answer.Body,
    };
  };

  #fill = (text = ''): string =>
    text
      .replaceAll('{state}', this.#state)
      .replaceAll('{stateCookie}', this.#stateCookie)
      .replaceAll('{token}', this.#token);

  async step(step: Step): Promise<StepAnswer> {
    this.#written = {};
    this.#sent = [];
    let answer: StepAnswer;
    try {
      answer = await this.#run(step);
    } catch (error) {
      if (!(error instanceof ArgoError)) throw error;
      answer = { Error: causeText(error), ...('claims' in error && { Claims: error.claims }) };
    }
    return { ...answer, Requests: this.#sent, Cache: this.#written, Now: Date.now() };
  }

  async #run(step: Step): Promise<StepAnswer> {
    const claims: Claims = step.Claims ?? {};
    switch (step.Op) {
      case 'login':
      case 'callback':
        return this.#http(step);
      case 'groups':
        return { Claims: await this.#requireSso().addGroups(claims) };
      case 'refresh':
        return { Token: (await this.#requireSso().refreshToken(claims)) ?? '' };
      case 'verify': {
        const session = await this.#sessions.verify(this.#fill(step.Token));
        return { Claims: session.claims, Token: session.renewedToken ?? '' };
      }
      case 'check': {
        const verified = await this.#provider.verify(this.#fill(step.Token), this.settings);
        return { Claims: verified.claims, Token: verified.accessTokenHash };
      }
      case 'authenticate': {
        const result = await this.#authenticator.authenticate({
          token: step.Token === undefined ? undefined : this.#fill(step.Token),
          authorization: (step.Authorization ?? []).map(this.#fill),
          cookies: cookiesOf({ headers: { cookie: this.#fill(step.Cookie) } }),
        });
        assert.equal(result.isRejected, result.error !== undefined);
        return {
          Token: result.renewedToken ?? '',
          ...(result.claims && { Claims: result.claims }),
          ...(result.error && { Error: causeText(result.error) }),
        };
      }
      case 'password':
        await this.#sessions.verifyPassword(step.Username ?? '', step.Password ?? '');
        return {};
      case 'create':
        this.#token = this.#sessions.create(step.Subject ?? '', step.Seconds ?? 0, step.ID ?? '');
        return { Token: this.#token };
      case 'revoke':
        await this.#sessions.revoke(step.ID ?? '', 3_600_000);
        return {};
      case 'cache': {
        const value = encrypt(step.Value ?? '', this.settings.serverEncryptionKey);
        this.#cache.set(step.Key ?? '', JSON.stringify(value.toString('base64')));
        return {};
      }
    }
  }

  #requireSso(): SsoClient {
    if (this.#sso === undefined) throw new Error('the scenario has no provider');
    return this.#sso;
  }

  async #http(step: Step): Promise<StepAnswer> {
    const sso = this.#requireSso();
    const headers = Object.fromEntries(
      Object.entries(step.Headers ?? {}).map(([name, value]) => [name, this.#fill(value)]),
    );
    const isLogin = step.Op === 'login';
    const answer = await throughHttp(
      step,
      this.#fill(step.Target),
      this.#fill(step.Body),
      headers,
      (request, response) =>
        isLogin ? sso.handleLogin(request, response) : sso.handleCallback(request, response),
    );
    if (isLogin) {
      const location = answer.Headers?.['location']?.[0] ?? '';
      this.#state = new URLSearchParams(location.split('?').slice(1).join('?')).get('state') ?? '';
      const cookie = answer.Headers?.['set-cookie']?.[0] ?? '';
      this.#stateCookie = /=([^;]*)/.exec(cookie)?.[1] ?? '';
    }
    return answer;
  }
}

/** Checks random and secret parts and replaces them by names, so that two answers can be compared. */
function normalize(op: Step['Op'], answer: StepAnswer, settings: ServerSettings): JsonObject {
  const key = settings.serverEncryptionKey;
  const now = answer.Now ?? 0;
  let verifier = '';
  const headers = Object.fromEntries(
    Object.entries(answer.Headers ?? {}).map(([name, values]) => [name.toLowerCase(), values]),
  );
  const cookies = (headers['set-cookie'] ?? []).map((cookie) => {
    const [, value = '', attributes = ''] = /^argocd\.oauthstate=([0-9a-f]*)(.*)$/.exec(cookie) ?? [];
    if (value === '') return cookie;
    const [nonce = '', returnUrl, secret = ''] = decrypt(Buffer.from(value, 'hex'), key)
      .toString()
      .split('\n');
    assert.match(nonce, /^[a-zA-Z]{24}$/);
    verifier = secret;
    const expires = /; Expires=([^;]*)/.exec(attributes)?.[1] ?? '';
    assert.equal(new Date(expires).toUTCString(), expires);
    assert.ok(Math.abs(Date.parse(expires) - now - 300_000) < 5000, expires);
    return `state ${returnUrl} ${secret === '' ? 'without' : 'with'} PKCE${attributes.replace(expires, '<time>')}`;
  });
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const hide = (text: string): string =>
    text
      .replace(/((?:[?&]|&amp;)(?:state|nonce)=)[a-zA-Z]{24}/g, '$1<random>')
      .replace(challenge, '<challenge>')
      .replace(/code_verifier=[\w-]{43}/, 'code_verifier=<verifier>');
  const location = headers['location']?.[0];
  return {
    status: answer.Status ?? 0,
    type: headers['content-type']?.[0] ?? '',
    sniff: headers['x-content-type-options']?.[0] ?? '',
    location: location === undefined ? '' : hide(location),
    cookies,
    body: withoutDetails(hide(answer.Body ?? '')),
    error: withoutDetails(answer.Error ?? '', now),
    // For groups the original returns the unchanged claims together with an error.
    claims: relativeTimes((op === 'groups' && answer.Error ? undefined : answer.Claims) ?? null, now),
    token: tokenText(answer.Token ?? '', now, settings.serverSignature),
    // Our session manager and the login code share a provider, and so what they know about it.
    requests: (answer.Requests ?? [])
      .filter(({ URL }) => op !== 'authenticate' || !URL.endsWith('/openid-configuration'))
      .map((request) => ({ ...request, Body: hide(request.Body) })),
    cache: Object.fromEntries(
      Object.entries(answer.Cache ?? {}).map(([name, entry]) => [
        name,
        entry && { value: cachedText(entry.Value, key, now), ttl: lifetime(entry.TTLMs, now) },
      ]),
    ),
  };
}

/** Times within a few seconds are the same: the tests take a moment. */
const nearly = (milliseconds: number): number => Math.round(milliseconds / 60_000) || 0;

const YEAR = 365 * 86_400_000;

/** When a value ends: relative to now, or for one that ends with a token of the test at a fixed time. */
const lifetime = (ttl: number, now: number): number => nearly(ttl > YEAR ? now + ttl : ttl);

function cachedText(stored: string, key: Uint8Array, now: number): unknown {
  const text = decrypt(Buffer.from(JSON.parse(stored), 'base64'), key).toString();
  if (['null', '[]', '{}'].includes(text)) return 'nothing';
  const value: unknown = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text;
  if (!isObject(value) || !isObject(value['token'])) return value;
  const relative = (time: unknown): unknown =>
    typeof time === 'string' && !time.startsWith('0001') ? nearly(Date.parse(time) - now) : time;
  return {
    ...value,
    session_start: relative(value['session_start']),
    token: { ...value['token'], expiry: relative(value['token']['expiry']) },
  };
}

/** Claims with times that count from the start, when that was a moment ago. */
function relativeTimes(claims: unknown, now: number): unknown {
  if (!isObject(claims)) return claims;
  const { iat, nbf, exp } = claims;
  if (typeof iat !== 'number' || Math.abs(iat * 1000 - now) > 5000) return claims;
  const since = (time: unknown): unknown => (typeof time === 'number' ? time - iat : time);
  return { ...claims, iat: 'now', nbf: since(nbf), exp: since(exp) };
}

/** The claims of a token that was just made, with relative times; any other token as it is. */
function tokenText(token: string, now: number, key: Uint8Array): unknown {
  if (token.split('.').length !== 3) return token;
  const { header, claims } = parseUnverified(token);
  const issuedAt = Number(claims['iat'] ?? 0);
  if (claims['iss'] !== 'argocd' || Math.abs(issuedAt * 1000 - now) > 5000) return token;
  const { iat, nbf, exp, jti, ...rest } = claims;
  assert.equal(nbf, iat);
  const again = {
    subject: stringClaim(claims, 'sub'),
    issuedAt,
    id: stringClaim(claims, 'jti'),
    ...(typeof exp === 'number' && { expiresAt: exp }),
  };
  assert.equal(signToken(again, key), token);
  const lifetime = exp === undefined ? 'forever' : Number(exp) - issuedAt;
  const isRandom = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(jti));
  return { header, ...rest, lifetime, jti: isRandom ? '<uuid>' : jti };
}

const SYNTAX_ERRORS =
  /unexpected end of JSON input|invalid character '(?:[^'\\]|\\.)+' (?:looking for beginning of (?:value|object key string)|after [a-z: -]+|in [a-z -]*[a-z](?: \(expecting '.'\))?)/g;

/**
 * Our JSON parser has its own words, those of Go depend on its version, some texts of the original show its bugs, and
 * Go maps have no order.
 */
function withoutDetails(text: string, now = 0): string {
  const [start = '', ...audiences] = text.split(/(?=error for aud )/);
  const sorted = audiences.map((part) => part.replace(/, $/, '')).sort();
  return (start + sorted.join(', '))
    .replace(/: %!w\(<nil>\)/g, '')
    .replace(': the provider refused the access token', '')
    .replace(/ '[^']*' is not a number/, ' is not a number')
    .replace(SYNTAX_ERRORS, 'invalid JSON')
    .replace(/Go struct field [\w.]+/g, 'Go value')
    .replace(/issued at '(\d{10})'/, (all, time) => (Math.abs(time * 1000 - now) < 5000 ? 'issued now' : all))
    .replace(/current time [^+]*\+0000 UTC(?: m=\S+)?/g, 'current time <now>');
}

/**
 * Plays scenarios on both sides and compares each step. Our side runs at the time of the recording, as tokens and
 * sessions end.
 */
export async function compareScenarios(
  name: string,
  make: () => Scenario[] | Promise<Scenario[]>,
): Promise<void> {
  const problems: string[] = [];
  mock.timers.enable({ apis: ['Date'] });
  for (const { input: scenario, answer } of await recorded(name, 'auth', make)) {
    const theirs = answer.result as StepAnswer[] | undefined;
    const manager = await SettingsManager.open(new FakeSource(objectsOf(scenario.World)), {
      logger: silentLogger,
    });
    try {
      let world: OurWorld;
      try {
        world = new OurWorld(manager, scenario);
      } catch (error) {
        assert.equal(errorMessage(error), answer.error);
        continue;
      }
      assert.equal(answer.error, undefined);
      for (const [index, step] of scenario.Steps.entries()) {
        const expectedAnswer = theirs?.[index] ?? {};
        mock.timers.setTime(expectedAnswer.Now ?? 0);
        const ours = normalize(step.Op, await world.step(step), world.settings);
        const expected = normalize(step.Op, expectedAnswer, world.settings);
        problems.push(...differences(ours, expected).map((text) => `${JSON.stringify(step)}\n${text}`));
      }
    } finally {
      await manager.close();
    }
  }
  mock.timers.reset();
  assert.equal(problems.length, 0, `${problems.length} differences\n${problems.slice(0, 40).join('\n')}`);
}

/** The parts of an answer that differ. */
const differences = (ours: JsonObject, expected: JsonObject): string[] =>
  Object.keys(expected)
    .filter((name) => !isDeepStrictEqual(ours[name], expected[name]))
    .map((name) => `  ${name}\n    + ${JSON.stringify(ours[name])}\n    - ${JSON.stringify(expected[name])}`);
