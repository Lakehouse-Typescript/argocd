/** Reads tags, manifests and blobs from a registry with the API of the OCI distribution specification. */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { ArgoError, type ArgoErrorCode, errorMessage, wrapError } from '../errors.ts';
import {
  basicAuth,
  type HttpRequest,
  type HttpResponse,
  readBody,
  sendRequest,
  type TlsSettings,
} from '../git/http.ts';
import type { ProxySettings } from '../git/proxy.ts';
import { tryParseUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import {
  getArray,
  getNumber,
  getObject,
  getString,
  isObject,
  type JsonObject,
  parseJsonObject,
} from '../json/index.ts';

/** Tells what a digest stands for. */
export interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
}

/** The parts of an image manifest that matter for applications. */
export interface ImageManifest {
  /** Media type of the configuration; tells Helm charts from other artifacts. */
  configType: string;
  layers: Descriptor[];
  annotations: Record<string, string>;
}

/** How to talk to a registry. */
export interface RegistryOptions {
  username?: string;
  password?: string;
  tls?: TlsSettings;
  proxy?: ProxySettings;
  /** Uses `http` instead of `https`. */
  plainHttp?: boolean;
  userAgent?: string;
}

/** Limit for manifests, tag lists and tokens. */
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
/** The registry decides how many pages of tags there are. */
const MAX_TAG_PAGES = 10_000;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_TOKEN_BYTES = 128 * 1024;

const MANIFEST_TYPES = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.artifact.manifest.v1+json',
].join(', ');

/** An answer of a registry other than the expected one. */
export class RegistryError extends ArgoError {
  readonly status: number;

  constructor(status: number, message: string) {
    super(errorCodeOf(status), message);
    this.name = 'RegistryError';
    this.status = status;
  }
}

function errorCodeOf(status: number): ArgoErrorCode {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  return status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE';
}

/** One repository of a registry. */
export class RegistryRepository {
  readonly #registry: string;
  readonly #name: string;
  readonly #options: RegistryOptions;
  readonly #origin: string;
  /** Header that the registry accepted for reading this repository. */
  #authorization: string | undefined;

  /** @param reference The repository without a scheme, for example `registry.example.com/charts/guestbook`. */
  constructor(reference: string, options: RegistryOptions = {}) {
    const { registry, repository } = parseReference(reference);
    this.#registry = registry;
    this.#name = repository;
    this.#options = options;
    const host = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
    this.#origin = `${options.plainHttp ? 'http' : 'https'}://${host}`;
  }

  /** Checks that the registry answers and accepts the credentials. */
  async ping(signal?: AbortSignal): Promise<void> {
    const response = await this.#send({ url: `${this.#origin}/v2/` }, false, signal);
    if (response.status === 200) {
      response.body.destroy();
      return;
    }
    if (response.status === 404) {
      response.body.destroy();
      throw new RegistryError(404, 'not found');
    }
    throw await toRegistryError('GET', response);
  }

  /** Lists all tags, or the first page with a single tag to test the access. */
  async tags(options: { onlyFirst?: boolean; signal?: AbortSignal | undefined } = {}): Promise<string[]> {
    const { onlyFirst = false, signal } = options;
    const tags: string[] = [];
    let url: string | undefined = `${this.#url('tags/list')}${onlyFirst ? '?n=1' : ''}`;
    for (let page = 0; url !== undefined; page++) {
      if (page === MAX_TAG_PAGES) {
        throw new ArgoError(
          'FAILED_PRECONDITION',
          `tag listing exceeded ${MAX_TAG_PAGES} pages: too many pages`,
        );
      }
      const response = await this.#send({ url }, true, signal);
      if (response.status !== 200) throw await toRegistryError('GET', response);
      const found = getArray(await readJson(response), 'tags');
      tags.push(...found.filter((tag) => typeof tag === 'string'));
      url = onlyFirst ? undefined : nextLink(response);
    }
    return tags;
  }

  /** Finds the manifest of a tag or a digest. */
  async resolve(reference: string, signal?: AbortSignal): Promise<Descriptor> {
    const digest = this.#validReference(reference);
    const request = {
      url: this.#url(`manifests/${digest}`),
      method: 'HEAD',
      headers: { accept: MANIFEST_TYPES },
    };
    const response = await this.#send(request, true, signal);
    response.body.destroy();
    if (response.status === 404) {
      const separator = digest.includes(':') ? '@' : ':';
      throw new RegistryError(404, `${this.#registry}/${this.#name}${separator}${digest}: not found`);
    }
    if (response.status !== 200) throw await toRegistryError('HEAD', response);
    return describe(response, digest);
  }

  /** Reads an image manifest. */
  async manifest(descriptor: Descriptor, signal?: AbortSignal): Promise<ImageManifest> {
    const { mediaType, digest } = descriptor;
    const request = { url: this.#url(`manifests/${digest}`), headers: { accept: mediaType } };
    const response = await this.#open(request, descriptor, signal);
    const received = mediaTypeOf(response);
    if (received !== mediaType) {
      response.body.destroy();
      const problem = `mismatch response Content-Type ${quote(received)}: expect ${quote(mediaType)}`;
      throw new ArgoError('UNAVAILABLE', `GET ${quote(response.url)}: ${problem}`);
    }
    const body = await readBody(response, MAX_METADATA_BYTES);
    const actual = createHash(algorithmOf(digest)).update(body).digest('hex');
    if (actual !== hexOf(digest)) throw new ArgoError('UNAVAILABLE', 'mismatched digest');
    return readManifest(parseJsonObject(body.toString('utf8')));
  }

  /** Opens a blob. The caller must check the digest of what it reads. */
  async openBlob(descriptor: Descriptor, signal?: AbortSignal): Promise<Readable> {
    assertDigest(descriptor.digest);
    const request = { url: this.#url(`blobs/${descriptor.digest}`) };
    return (await this.#open(request, descriptor, signal)).body;
  }

  #url(path: string): string {
    return `${this.#origin}/v2/${this.#name}/${path}`;
  }

  /** The tag or digest in a reference, which may be a complete one with the name of the repository. */
  #validReference(text: string): string {
    const full = tryParseReference(text);
    if (full && (full.registry !== this.#registry || full.repository !== this.#name)) {
      const expected = `${this.#registry}/${this.#name}`;
      throw invalid(`mismatch between received ${quote(text)} and expected ${quote(expected)}`);
    }
    const reference = full ? full.reference : text.slice(text.indexOf('@') + 1);
    if (reference === '') throw new ArgoError('INVALID_ARGUMENT', 'invalid reference');
    if (reference.includes(':') || text.includes('@')) assertDigest(reference);
    else assertTag(reference);
    return reference;
  }

  async #open(
    request: HttpRequest,
    { digest, size }: Descriptor,
    signal: AbortSignal | undefined,
  ): Promise<HttpResponse> {
    const response = await this.#send(request, true, signal);
    const fail = (problem: string): ArgoError => {
      response.body.destroy();
      return new ArgoError('UNAVAILABLE', `GET ${quote(response.url)}: ${problem}`);
    };
    if (response.status === 404) {
      response.body.destroy();
      throw new RegistryError(404, `${digest}: not found`);
    }
    if (response.status !== 200) throw await toRegistryError('GET', response);
    const length = response.headers['content-length'];
    if (length !== undefined && Number(length) !== size) throw fail('mismatch Content-Length');
    const received = response.headers['docker-content-digest'];
    if (received && received !== digest) throw fail(digestMismatch(received, digest));
    return response;
  }

  /** Sends a request, and once more with credentials when the registry asks for them. */
  async #send(
    request: HttpRequest,
    isForRepository: boolean,
    signal: AbortSignal | undefined,
  ): Promise<HttpResponse> {
    const send = (authorization: string | undefined): Promise<HttpResponse> =>
      this.#request(
        { ...request, headers: { ...request.headers, ...(authorization ? { authorization } : {}) } },
        signal,
      );
    const response = await send(isForRepository ? this.#authorization : undefined);
    // Another server that the registry redirects to must not get the credentials.
    if (response.status !== 401 || new URL(response.url).origin !== new URL(request.url).origin)
      return response;
    const { scheme, parameters } = parseChallenge(response.headers['www-authenticate'] ?? '');
    if (scheme !== 'basic' && scheme !== 'bearer') return response;
    response.body.destroy();
    let authorization: string;
    try {
      authorization =
        scheme === 'basic'
          ? this.#basicAuthorization()
          : `Bearer ${await this.#fetchToken(parameters, isForRepository, signal)}`;
    } catch (error) {
      throw wrapError(`${request.method ?? 'GET'} ${quote(response.url)}`, error);
    }
    if (isForRepository) this.#authorization = authorization;
    return send(authorization);
  }

  #basicAuthorization(): string {
    const { username = '', password = '' } = this.#options;
    if (username === '' && password === '') {
      throw new ArgoError('UNAUTHENTICATED', 'basic credential not found');
    }
    if (username === '' || password === '') {
      throw new ArgoError('UNAUTHENTICATED', 'missing username or password for basic auth');
    }
    return basicAuth(username, password);
  }

  async #fetchToken(
    parameters: ReadonlyMap<string, string>,
    isForRepository: boolean,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const { username = '', password = '' } = this.#options;
    const url = this.#tokenUrl(parameters, isForRepository);
    const hasCredentials = username !== '' || password !== '';
    const headers = hasCredentials ? { authorization: basicAuth(username, password) } : {};
    const response = await this.#request({ url, headers }, signal);
    if (response.status !== 200) throw await toRegistryError('GET', response);
    const answer = await readJson(response, MAX_TOKEN_BYTES);
    const token = getString(answer, 'access_token') || getString(answer, 'token');
    if (!token) throw new ArgoError('UNAUTHENTICATED', `GET ${quote(response.url)}: empty token returned`);
    return token;
  }

  #tokenUrl(parameters: ReadonlyMap<string, string>, isForRepository: boolean): string {
    const realm = parameters.get('realm') ?? '';
    assertRealm(realm, new URL(this.#origin));
    const url = new URL(realm);
    const service = parameters.get('service');
    if (service) url.searchParams.set('service', service);
    const own = isForRepository ? [`repository:${this.#name}:pull`] : [];
    const wanted = (parameters.get('scope') ?? '').split(' ').filter((scope) => scope !== '');
    for (const scope of mergeScopes([...own, ...wanted])) url.searchParams.append('scope', scope);
    return url.href;
  }

  #request(request: HttpRequest, signal: AbortSignal | undefined): Promise<HttpResponse> {
    const { tls, proxy, userAgent } = this.#options;
    return sendRequest({
      ...request,
      headers: {
        // Sizes and digests are those of what is sent.
        'accept-encoding': 'identity',
        ...(userAgent ? { 'user-agent': userAgent } : {}),
        ...request.headers,
      },
      ...(tls ? { tls } : {}),
      ...(proxy ? { proxy } : {}),
      isStrictOrigin: true,
      signal,
    });
  }
}

const invalid = (problem: string): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', `invalid reference: ${problem}`);

const digestMismatch = (received: string, expected: string): string =>
  `invalid response; digest mismatch in Docker-Content-Digest: received ${quote(received)} when expecting ${quote(expected)}`;

interface Reference {
  registry: string;
  repository: string;
  reference: string;
}

const REPOSITORY = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;

function parseReference(text: string): Reference {
  const slash = text.indexOf('/');
  if (slash < 0) throw invalid('missing registry or repository');
  const registry = text.slice(0, slash);
  const path = text.slice(slash + 1);
  const [beforeDigest = '', ...digest] = path.split('@');
  const [repository = '', ...tag] = beforeDigest.split(':');
  if (tryParseUrl(`dummy://${registry}`)?.host !== registry || registry === '') {
    throw invalid(`invalid registry ${quote(registry)}`);
  }
  if (!REPOSITORY.test(repository)) {
    throw invalid(`invalid repository ${quote(repository)}`);
  }
  const reference = digest.length > 0 ? digest.join('@') : tag.join(':');
  if (reference !== '') {
    if (digest.length > 0) assertDigest(reference);
    else assertTag(reference);
  }
  return { registry, repository, reference };
}

function tryParseReference(text: string): Reference | undefined {
  try {
    return parseReference(text);
  } catch {
    return undefined;
  }
}

function assertTag(tag: string): void {
  if (!/^\w[\w.-]{0,127}$/.test(tag)) throw invalid(`invalid tag ${quote(tag)}`);
}

const DIGEST_LENGTHS = new Map([
  ['sha256', 64],
  ['sha384', 96],
  ['sha512', 128],
]);

/** Throws when a text is not a digest such as `sha256:…`. */
function assertDigest(digest: string): void {
  const fail = (problem: string): ArgoError => invalid(`invalid digest ${quote(digest)}: ${problem}`);
  const [, algorithm = '', hash = ''] =
    /^([a-z0-9]+(?:[.+_-][a-z0-9]+)*):([a-zA-Z0-9=_-]+)$/.exec(digest) ?? [];
  if (algorithm === '') throw fail('invalid checksum digest format');
  const length = DIGEST_LENGTHS.get(algorithm);
  if (length === undefined) throw fail('unsupported digest algorithm');
  if (hash.length !== length) throw fail('invalid checksum digest length');
  if (!/^[a-f0-9]+$/.test(hash)) throw fail('invalid checksum digest format');
}

/** The name of the hash function of a valid digest. */
export const algorithmOf = (digest: string): string => digest.slice(0, digest.indexOf(':'));

/** The hash of a valid digest without the name of the function. */
export const hexOf = (digest: string): string => digest.slice(digest.indexOf(':') + 1);

const mediaTypeOf = (response: HttpResponse): string =>
  (response.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';

/** Describes a manifest from the answer to a HEAD request. */
function describe(response: HttpResponse, reference: string): Descriptor {
  const fail = (problem: string): ArgoError =>
    new ArgoError('UNAVAILABLE', `HEAD ${quote(response.url)}: ${problem}`);
  const mediaType = mediaTypeOf(response);
  if (mediaType === '') throw fail('invalid response `Content-Type` header; mime: no media type');
  const length = response.headers['content-length'];
  if (length === undefined) throw fail('unknown response Content-Length');
  const received = response.headers['docker-content-digest'];
  const expected = reference.includes(':') ? reference : undefined;
  if (received) {
    try {
      assertDigest(received);
    } catch (error) {
      throw fail(
        `invalid response header value: \`Docker-Content-Digest: ${received}\`; ${errorMessage(error)}`,
      );
    }
  }
  const digest = received || expected;
  if (digest === undefined) {
    throw new ArgoError('UNAVAILABLE', 'HTTP HEAD request missing required header "Docker-Content-Digest"');
  }
  if (expected !== undefined && digest !== expected) throw fail(digestMismatch(digest, expected));
  return { mediaType, digest, size: Number(length) };
}

function readManifest(json: JsonObject): ImageManifest {
  const layers = getArray(json, 'layers').map((layer) => {
    if (!isObject(layer)) throw new ArgoError('INVALID_ARGUMENT', 'layer of the manifest is not an object');
    return {
      mediaType: getString(layer, 'mediaType'),
      digest: getString(layer, 'digest'),
      size: getNumber(layer, 'size') ?? 0,
    };
  });
  const annotations = Object.entries(getObject(json, 'annotations') ?? {});
  return {
    configType: getString(json, 'config', 'mediaType'),
    layers,
    annotations: Object.fromEntries(
      annotations.filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  };
}

async function readJson(response: HttpResponse, maxBytes = MAX_METADATA_BYTES): Promise<JsonObject> {
  try {
    return parseJsonObject((await readBody(response, maxBytes)).toString('utf8'));
  } catch (error) {
    throw wrapError(`GET ${quote(response.url)}: failed to decode response`, error);
  }
}

/** The error of a registry in the words of the original. */
async function toRegistryError(method: string, response: HttpResponse): Promise<RegistryError> {
  let text = '';
  if (method !== 'HEAD') {
    try {
      const body = parseJsonObject((await readBody(response, MAX_ERROR_BYTES)).toString('utf8'));
      text = getArray(body, 'errors').filter(isObject).map(describeProblem).join('; ');
    } catch {
      // Most servers in front of a registry answer with HTML.
    }
  }
  const { status, statusText, url } = response;
  const reason = text || statusText.slice(String(status).length + 1);
  return new RegistryError(status, `${method} ${quote(url)}: response status code ${status}: ${reason}`);
}

function describeProblem(problem: JsonObject): string {
  const code = getString(problem, 'code').replaceAll('_', ' ').toLowerCase();
  const message = getString(problem, 'message');
  if (!message) return code;
  const { detail } = problem;
  if (detail === undefined || detail === null) return `${code}: ${message}`;
  return `${code}: ${message}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
}

/** The next page of a list. It must be on the same server. */
function nextLink(response: HttpResponse): string | undefined {
  const link = response.headers['link'];
  if (!link) return undefined;
  const fail = (problem: string): ArgoError =>
    new ArgoError('UNAVAILABLE', `invalid next link ${quote(link)}: ${problem}`);
  if (!link.startsWith('<')) throw fail("missing '<'");
  const end = link.indexOf('>');
  if (end < 0) throw fail("missing '>'");
  const current = new URL(response.url);
  let next: URL;
  try {
    next = new URL(link.slice(1, end), current);
  } catch {
    throw fail('not a URL');
  }
  if (next.origin !== current.origin) throw fail(`not the same origin as ${quote(response.url)}`);
  return next.href;
}

/** Reads a `WWW-Authenticate` header. Names are case-sensitive except for the scheme. */
export function parseChallenge(header: string): { scheme: string; parameters: Map<string, string> } {
  const [scheme = ''] = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]*/.exec(header) ?? [];
  const parameters = new Map<string, string>();
  const pattern =
    /[ \t]*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+\-.^_`|~0-9A-Za-z]+))[ \t]*(,|$)/y;
  pattern.lastIndex = scheme.length;
  for (let match = pattern.exec(header); match; match = pattern.exec(header)) {
    const [, name = '', quoted, plain = '', separator] = match;
    parameters.set(name, quoted === undefined ? plain : quoted.replace(/\\(.)/g, '$1'));
    if (separator === '') break;
  }
  return { scheme: scheme.toLowerCase(), parameters };
}

/** Joins scopes for the same resource and sorts them. */
function mergeScopes(scopes: readonly string[]): string[] {
  const other = new Set<string>();
  const actions = new Map<string, Set<string>>();
  for (const scope of scopes) {
    const end = scope.lastIndexOf(':');
    const resource = scope.slice(0, end);
    if (!resource.includes(':')) {
      other.add(scope);
      continue;
    }
    const names = scope
      .slice(end + 1)
      .split(',')
      .filter((name) => name !== '');
    if (names.length > 0) actions.set(resource, new Set([...(actions.get(resource) ?? []), ...names]));
  }
  const joined = [...actions].map(
    ([resource, names]) => `${resource}:${names.has('*') ? '*' : [...names].sort().join(',')}`,
  );
  return [...other, ...joined].sort();
}

/** The registry chooses where the credentials are sent, so it must not name an insecure or internal server. */
function assertRealm(realm: string, registry: URL): void {
  const fail = (problem: string): ArgoError => new ArgoError('UNAUTHENTICATED', `bearer realm ${problem}`);
  if (!URL.canParse(realm)) throw fail(`${quote(realm)} is not a URL`);
  const { protocol, hostname } = new URL(realm);
  if (protocol === 'http:' && registry.protocol === 'https:') {
    throw fail(`${quote(realm)} uses http but registry was contacted over https`);
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw fail(`${quote(realm)} uses unsupported scheme ${quote(protocol.slice(0, -1))}`);
  }
  if (hostname !== registry.hostname && isInternalAddress(hostname)) {
    throw fail(`host ${quote(hostname)} is a loopback, link-local, private, or unspecified address`);
  }
}

/** True for addresses that only exist in the own network or on the own machine. */
function isInternalAddress(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) === 4) {
    return /^(?:0\.0\.0\.0$|127\.|10\.|192\.168\.|169\.254\.|224\.0\.0\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(
      host,
    );
  }
  if (isIP(host) !== 6) return false;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const [high, low] = [Number.parseInt(mapped[1] ?? '', 16), Number.parseInt(mapped[2] ?? '', 16)];
    return isInternalAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return /^(?:::1?$|fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:|ff[0-9a-f]2:)/.test(host);
}
