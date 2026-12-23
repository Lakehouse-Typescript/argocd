/**
 * Reads what GitHub, GitLab, Azure DevOps and the GitHub container registry send when something changes. Nothing here
 * belongs to ApplicationSets, so that every webhook handler can use it.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ArgoError, isArgoError, wrapError } from '../errors.ts';
import { getArray, getPath, isObject } from '../json/index.ts';
import { parseGoJson } from './go-json.ts';

/** A webhook request whose body has been read. */
export interface WebhookRequest {
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** Somebody pushed to a branch or a tag. */
export interface PushEvent {
  readonly type: 'push';
  /** The page of the repository; the URL of the repository itself for Azure DevOps. */
  readonly repositoryUrl: string;
  /** The branch or tag without `refs/heads/` or `refs/tags/`. */
  readonly revision: string;
  /** True when the default branch has changed. */
  readonly touchedHead: boolean;
  /** True when GitLab says that a tag has changed. */
  readonly isTag: boolean;
  /** Commits before and after the push, as far as the sender names them. */
  readonly before: string;
  readonly after: string;
  /** Files that the commits add, change or remove. Azure DevOps does not send them. */
  readonly changedFiles: readonly string[];
}

/** Something happened to a pull request. `action` has the word of the sender. */
export type PullRequestEvent =
  | {
      readonly type: 'pullRequest';
      readonly provider: 'gitHub';
      readonly action: string;
      readonly owner: string;
      readonly repository: string;
      /** URL of the repository in the API. */
      readonly repositoryUrl: string;
    }
  | {
      readonly type: 'pullRequest';
      readonly provider: 'gitLab';
      readonly action: string;
      readonly projectId: string;
      readonly projectPath: string;
      /** The page of the project. */
      readonly repositoryUrl: string;
    }
  | {
      readonly type: 'pullRequest';
      readonly provider: 'azureDevOps';
      readonly action: string;
      readonly project: string;
      readonly repository: string;
    };

/** Somebody pushed an image to a registry. */
export interface RegistryEvent {
  readonly type: 'registry';
  /** Host of the registry. */
  readonly registry: string;
  readonly repository: string;
  readonly tag: string;
}

/** An event that is fine but tells nothing that a handler has to know. */
export interface OtherEvent {
  readonly type: 'other';
}

/** What a webhook request says. */
export type WebhookEvent = PushEvent | PullRequestEvent | RegistryEvent | OtherEvent;

/** How to read an event. */
export interface ParseOptions {
  /** Shared with the sender. When it is empty, signatures are not checked and GitLab must not send a token. */
  readonly secret: string;
  /** Also accept events about pull requests, which are an error otherwise. */
  readonly pullRequests?: boolean;
}

const OTHER: OtherEvent = { type: 'other' };

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
const refused = (message: string): ArgoError => new ArgoError('UNAUTHENTICATED', message);

/** Message of the error for a body that is empty or larger than allowed. */
export const PAYLOAD_ERROR = 'error parsing payload';

/**
 * Reads the body of a request. Throws INVALID_ARGUMENT with {@link PAYLOAD_ERROR} when it has more than `maxBytes`; the
 * connection has to be closed then, because the rest is not read.
 */
export async function readWebhookRequest(
  request: IncomingMessage,
  maxBytes: number,
): Promise<WebhookRequest> {
  if (Number(request.headers['content-length'] ?? 0) > maxBytes) throw invalid(PAYLOAD_ERROR);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Without `destroyOnReturn` there would be no connection left for the answer.
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw invalid(PAYLOAD_ERROR);
      chunks.push(chunk);
    }
  } catch (error) {
    throw isArgoError(error) ? error : new ArgoError('INVALID_ARGUMENT', PAYLOAD_ERROR, { cause: error });
  }
  const { method = '', headers } = request;
  return { method, headers, body: Buffer.concat(chunks) };
}

/** Compares two secrets in a time that says nothing about them. Node.js reads headers as Latin-1. */
export function isSameSecret(sent: string, expected: string): boolean {
  const hash = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();
  return timingSafeEqual(hash(Buffer.from(sent, 'latin1')), hash(Buffer.from(expected)));
}

/** True when a signature in hexadecimal digits was made with the secret. */
export const isSignedWith = (
  secret: string,
  body: Buffer,
  signature: string,
  algorithm = 'sha256',
): boolean => isSameSecret(signature, createHmac(algorithm, secret).update(body).digest('hex'));

/** A header that the sender should send only once. */
export function headerOf({ headers }: Pick<WebhookRequest, 'headers'>, name: string): string {
  const value = headers[name.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/** The last part of a ref: `feature/a` for `refs/heads/feature/a`. */
export function parseRevision(ref: string): string {
  const parts = ref.split('/');
  return parts.length > 2 ? parts.slice(2).join('/') : (parts.at(-1) ?? '');
}

/** Reads the fields of a payload; those that are not there are empty as in Go. */
class Payload {
  readonly #value: unknown;
  readonly #type: string;

  /** `type` is the name of the original for the payload; its errors have it. */
  constructor(body: Buffer, type: string) {
    const value = parseGoJson(body.toString('utf8'));
    if (value !== null && !isObject(value))
      throw invalid(`json: cannot unmarshal ${kindOf(value)} into Go value of type ${type}`);
    this.#value = value;
    this.#type = type.replace(/^.*\./, '');
  }

  text(...path: (string | number)[]): string {
    const value = getPath(this.#value, ...path) ?? '';
    if (typeof value !== 'string') throw this.#mismatch(value, path, 'string');
    return value;
  }

  id(...path: string[]): string {
    const value = getPath(this.#value, ...path) ?? 0;
    if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) throw this.#mismatch(value, path, 'int64');
    return String(value);
  }

  list(...path: string[]): readonly unknown[] {
    return getArray(this.#value, ...path);
  }

  #mismatch(value: unknown, path: readonly (string | number)[], type: string): ArgoError {
    const field = [this.#type, ...path.filter((step) => typeof step === 'string')].join('.');
    return invalid(`json: cannot unmarshal ${kindOf(value)} into Go struct field ${field} of type ${type}`);
  }
}

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number' && !Number.isInteger(value)) return `number ${value}`;
  return typeof value === 'bigint' ? 'number' : typeof value;
}

/** What pushes to GitHub and GitLab have in common. */
function pushEvent(payload: Payload, repositoryUrl: string, defaultBranch: string, isTag = false): PushEvent {
  const revision = parseRevision(payload.text('ref'));
  const files = (commit: unknown, key: string): string[] =>
    getArray(commit, key).filter((file) => typeof file === 'string');
  return {
    type: 'push',
    repositoryUrl,
    revision,
    touchedHead: revision === defaultBranch,
    isTag,
    before: parseRevision(payload.text('before')),
    after: parseRevision(payload.text('after')),
    changedFiles: payload
      .list('commits')
      .flatMap((commit) => ['added', 'modified', 'removed'].flatMap((key) => files(commit, key))),
  };
}

function checkMethod({ method }: WebhookRequest): void {
  if (method !== 'POST') throw invalid('invalid HTTP Method');
}

/** True for a request that {@link parseGitHubEvent} reads. */
export const isGitHubEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  !['', 'package'].includes(headerOf(request, 'X-GitHub-Event'));

/** Reads an event of a GitHub repository. Throws UNAUTHENTICATED when its signature is wrong. */
export function parseGitHubEvent(request: WebhookRequest, options: ParseOptions): WebhookEvent {
  const { secret, pullRequests = false } = options;
  checkMethod(request);
  const event = headerOf(request, 'X-GitHub-Event');
  if (event !== 'push' && event !== 'ping' && !(event === 'pull_request' && pullRequests))
    throw invalid('event not defined to be parsed');
  const { body } = request;
  if (body.length === 0) throw invalid(PAYLOAD_ERROR);
  if (secret !== '') {
    const signature = headerOf(request, 'X-Hub-Signature-256');
    if (signature === '') throw refused('missing X-Hub-Signature-256 Header');
    if (!isSignedWith(secret, body, signature.replace(/^sha256=/, '')))
      throw refused('HMAC verification failed');
  }
  if (event === 'push') {
    const payload = new Payload(body, 'github.PushPayload');
    return pushEvent(
      payload,
      payload.text('repository', 'html_url'),
      payload.text('repository', 'default_branch'),
    );
  }
  if (event === 'ping') {
    new Payload(body, 'github.PingPayload');
    return OTHER;
  }
  const payload = new Payload(body, 'github.PullRequestPayload');
  return {
    type: 'pullRequest',
    provider: 'gitHub',
    action: payload.text('action'),
    owner: payload.text('repository', 'owner', 'login'),
    repository: payload.text('repository', 'name'),
    repositoryUrl: payload.text('repository', 'url'),
  };
}

/** True for a request that {@link parseGitHubPackageEvent} reads. */
export const isGitHubPackageEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-GitHub-Event') === 'package';

/**
 * Reads an event of the GitHub container registry. It tells nothing unless a tag of an image has been published. Throws
 * UNAUTHENTICATED when its signature is wrong.
 */
export function parseGitHubPackageEvent(
  request: WebhookRequest,
  { secret }: Pick<ParseOptions, 'secret'>,
): RegistryEvent | OtherEvent {
  const { body } = request;
  if (secret !== '') {
    const signature = headerOf(request, 'X-Hub-Signature-256');
    if (signature === '') throw refused('HMAC verification failed: missing X-Hub-Signature-256 header');
    const isValid = signature.startsWith('sha256=') && isSignedWith(secret, body, signature.slice(7));
    if (!isValid) throw refused('HMAC verification failed: signature mismatch');
  }
  try {
    const payload = new Payload(body, 'webhook.GHCRPayload');
    const tag = payload.text('package', 'package_version', 'container_metadata', 'tag', 'name');
    const owner = payload.text('package', 'owner', 'login');
    const repository = `${owner}/${payload.text('package', 'name')}`;
    const isContainer = payload.text('package', 'package_type').toLowerCase() === 'container';
    const isPublished = payload.text('action') === 'published';
    if (!isPublished || !isContainer || tag === '') return OTHER;
    return { type: 'registry', registry: 'ghcr.io', repository, tag };
  } catch (error) {
    throw wrapError('failed to unmarshal GHCR webhook payload', error);
  }
}

/** True for a request that {@link parseGitLabEvent} reads. */
export const isGitLabEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-Gitlab-Event') !== '';

const GITLAB_HOOKS = new Map([
  ['Push Hook', 'push'],
  ['Tag Push Hook', 'tag_push'],
  ['Merge Request Hook', 'merge_request'],
]);

const GITLAB_CHANGES: ReadonlySet<string> = new Set(GITLAB_HOOKS.values());

/** Events of a whole GitLab server that have nothing to do with the content of repositories. */
const GITLAB_ADMIN_EVENT =
  /^(?:project_(?:create|destroy|rename|transfer|update)|user_(?:add_to|remove_from|update_for)_(?:team|group)|user_(?:create|destroy|failed_login|rename)|key_(?:create|destroy)|group_(?:create|destroy|rename))$/;

/** Reads an event of a GitLab project or server. Throws UNAUTHENTICATED when its token is wrong. */
export function parseGitLabEvent(request: WebhookRequest, options: ParseOptions): WebhookEvent {
  const { secret, pullRequests = false } = options;
  checkMethod(request);
  // Like the original, this also refuses a token when none is expected.
  if (!isSameSecret(headerOf(request, 'X-Gitlab-Token'), secret))
    throw refused('X-Gitlab-Token validation failed');
  const { body } = request;
  if (body.length === 0) throw invalid(PAYLOAD_ERROR);
  const hook = headerOf(request, 'X-Gitlab-Event');
  const change = hook === 'System Hook' ? systemHookChange(body) : GITLAB_HOOKS.get(hook);
  if (change === '') return OTHER;
  if (change === undefined || (change === 'merge_request' && !pullRequests))
    throw invalid('event not defined to be parsed');
  if (change !== 'merge_request') {
    const isTag = change === 'tag_push';
    const payload = new Payload(body, `gitlab.${isTag ? 'Tag' : 'Push'}EventPayload`);
    const branch = payload.text('project', 'default_branch');
    return pushEvent(payload, payload.text('project', 'web_url'), branch, isTag);
  }
  const payload = new Payload(body, 'gitlab.MergeRequestEventPayload');
  return {
    type: 'pullRequest',
    provider: 'gitLab',
    action: payload.text('object_attributes', 'action'),
    projectId: payload.id('object_attributes', 'target_project_id'),
    projectPath: payload.text('project', 'path_with_namespace'),
    repositoryUrl: payload.text('project', 'web_url'),
  };
}

/** What a system hook is about: a push, a tag, a merge request, or nothing of interest (empty). */
function systemHookChange(body: Buffer): string {
  const payload = new Payload(body, 'gitlab.SystemHookPayload');
  const kind = payload.text('object_kind');
  if (GITLAB_CHANGES.has(kind)) return kind;
  const event = payload.text('event_name');
  if (GITLAB_CHANGES.has(event)) return event;
  if (GITLAB_ADMIN_EVENT.test(event)) return '';
  throw invalid('unknown system hook event System Hook');
}

/** True for a request that {@link parseAzureDevOpsEvent} reads. */
export const isAzureDevOpsEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-Vss-Activityid') !== '';

/** The login that Azure DevOps sends with its events. Requests are not checked when both are empty. */
export interface AzureDevOpsLogin {
  readonly username: string;
  readonly password: string;
}

/** Reads an event of an Azure DevOps project. Throws UNAUTHENTICATED when its login is wrong. */
export function parseAzureDevOpsEvent(request: WebhookRequest, login: AzureDevOpsLogin): WebhookEvent {
  if (!hasLogin(request, login)) throw refused('basic auth verification failed');
  checkMethod(request);
  const { body } = request;
  let type: string;
  try {
    if (body.length === 0) throw invalid(PAYLOAD_ERROR);
    type = new Payload(body, 'azuredevops.BasicEvent').text('eventType');
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', PAYLOAD_ERROR, { cause: error });
  }
  switch (type) {
    case 'git.push':
      return azurePush(new Payload(body, 'azuredevops.GitPushEvent'));
    case 'git.pullrequest.created':
    case 'git.pullrequest.merged':
    case 'git.pullrequest.updated': {
      const payload = new Payload(body, 'azuredevops.GitPullRequestEvent');
      return {
        type: 'pullRequest',
        provider: 'azureDevOps',
        action: type,
        project: payload.text('resource', 'repository', 'project', 'name'),
        repository: payload.text('resource', 'repository', 'name'),
      };
    }
    case 'build.complete':
      return OTHER;
    default:
      throw invalid(`unknown event ${type}`);
  }
}

function hasLogin(request: WebhookRequest, { username, password }: AzureDevOpsLogin): boolean {
  if (username === '' && password === '') return true;
  const [, encoded] = /^basic (.*)$/i.exec(headerOf(request, 'Authorization')) ?? [];
  if (encoded === undefined) return false;
  const sent = Buffer.from(encoded, 'base64').toString('latin1');
  return isSameSecret(sent, `${username}:${password}`);
}

function azurePush(payload: Payload): PushEvent | OtherEvent {
  // A push always changes something.
  if (payload.list('resource', 'refUpdates').length === 0) return OTHER;
  const update = (field: string): string => payload.text('resource', 'refUpdates', 0, field);
  const ref = update('name');
  return {
    type: 'push',
    repositoryUrl: payload.text('resource', 'repository', 'remoteUrl'),
    revision: parseRevision(ref),
    touchedHead: ref === payload.text('resource', 'repository', 'defaultBranch'),
    isTag: false,
    before: parseRevision(update('oldObjectId')),
    after: parseRevision(update('newObjectId')),
    changedFiles: [],
  };
}
