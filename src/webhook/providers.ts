/** Reads what the hosts of Git repositories send when something changes. */
import { ArgoError } from '../errors.ts';
import { getString } from '../json/index.ts';
import {
  type BitbucketRepository,
  OTHER,
  type OtherEvent,
  type PushEvent,
  parseRevision,
  type WebhookEvent,
} from './events.ts';
import { Payload } from './payload.ts';
import {
  checkMethod,
  contentOf,
  headerOf,
  invalid,
  isSameSecret,
  isSignedWith,
  PAYLOAD_ERROR,
  refused,
  type WebhookRequest,
} from './request.ts';

/** How to read an event. */
export interface ParseOptions {
  /** Shared with the sender. */
  readonly secret: string;
  /** Also accept events about pull requests, which are an error otherwise. */
  readonly pullRequests?: boolean;
}

type Secret = Pick<ParseOptions, 'secret'>;

const NOT_WANTED = 'event not defined to be parsed';

/** What pushes to GitHub, GitLab and Gogs have in common. */
function pushEvent(payload: Payload, repositoryUrl: string, defaultBranch: string, isTag = false): PushEvent {
  const revision = parseRevision(payload.text('ref'));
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
      .flatMap((commit) => ['added', 'modified', 'removed'].flatMap((key) => commit.texts(key))),
  };
}

// GitHub

/** True for a request that {@link parseGitHubEvent} reads. */
export const isGitHubEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  !['', 'package'].includes(headerOf(request, 'X-GitHub-Event'));

/** Reads an event of a GitHub repository. Throws UNAUTHENTICATED when its signature is wrong. */
export function parseGitHubEvent(request: WebhookRequest, options: ParseOptions): WebhookEvent {
  const { secret, pullRequests = false } = options;
  checkMethod(request);
  const event = headerOf(request, 'X-GitHub-Event');
  if (event !== 'push' && event !== 'ping' && !(event === 'pull_request' && pullRequests))
    throw invalid(NOT_WANTED);
  const body = contentOf(request);
  if (secret !== '') {
    const signature = headerOf(request, 'X-Hub-Signature-256');
    if (signature === '') throw refused('missing X-Hub-Signature-256 Header');
    if (!isSignedWith(secret, body, signature.replace(/^sha256=/, '')))
      throw refused('HMAC verification failed');
  }
  if (event === 'push') {
    const payload = Payload.parse(body, 'github.PushPayload');
    const url = payload.text('repository', 'html_url');
    return pushEvent(payload, url, payload.text('repository', 'default_branch'));
  }
  if (event === 'ping') {
    Payload.parse(body, 'github.PingPayload');
    return OTHER;
  }
  const payload = Payload.parse(body, 'github.PullRequestPayload');
  return {
    type: 'pullRequest',
    provider: 'gitHub',
    action: payload.text('action'),
    owner: payload.text('repository', 'owner', 'login'),
    repository: payload.text('repository', 'name'),
    repositoryUrl: payload.text('repository', 'url'),
  };
}

// GitLab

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

/**
 * Reads an event of a GitLab project or server. Throws UNAUTHENTICATED when its token is wrong; without a secret there
 * must be no token.
 */
export function parseGitLabEvent(request: WebhookRequest, options: ParseOptions): WebhookEvent {
  const { secret, pullRequests = false } = options;
  checkMethod(request);
  if (!isSameSecret(headerOf(request, 'X-Gitlab-Token'), secret))
    throw refused('X-Gitlab-Token validation failed');
  const body = contentOf(request);
  const hook = headerOf(request, 'X-Gitlab-Event');
  const change = hook === 'System Hook' ? systemHookChange(body) : GITLAB_HOOKS.get(hook);
  if (change === '') return OTHER;
  if (change === undefined || (change === 'merge_request' && !pullRequests)) throw invalid(NOT_WANTED);
  if (change !== 'merge_request') {
    const isTag = change === 'tag_push';
    const payload = Payload.parse(body, `gitlab.${isTag ? 'Tag' : 'Push'}EventPayload`);
    const branch = payload.text('project', 'default_branch');
    return pushEvent(payload, payload.text('project', 'web_url'), branch, isTag);
  }
  const payload = Payload.parse(body, 'gitlab.MergeRequestEventPayload');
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
  const payload = Payload.parse(body, 'gitlab.SystemHookPayload');
  const kind = payload.text('object_kind');
  if (GITLAB_CHANGES.has(kind)) return kind;
  const event = payload.text('event_name');
  if (GITLAB_CHANGES.has(event)) return event;
  if (GITLAB_ADMIN_EVENT.test(event)) return '';
  throw invalid('unknown system hook event System Hook');
}

// Azure DevOps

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
  const body = contentOf(request);
  let type: string;
  try {
    type = Payload.parse(body, 'azuredevops.BasicEvent').text('eventType');
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', PAYLOAD_ERROR, { cause: error });
  }
  switch (type) {
    case 'git.push':
      return azurePush(Payload.parse(body, 'azuredevops.GitPushEvent'));
    case 'git.pullrequest.created':
    case 'git.pullrequest.merged':
    case 'git.pullrequest.updated': {
      const payload = Payload.parse(body, 'azuredevops.GitPullRequestEvent');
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
  const [update] = payload.list('resource', 'refUpdates');
  if (!update) return OTHER;
  const ref = update.text('name');
  return {
    type: 'push',
    repositoryUrl: payload.text('resource', 'repository', 'remoteUrl'),
    revision: parseRevision(ref),
    touchedHead: ref === payload.text('resource', 'repository', 'defaultBranch'),
    isTag: false,
    before: parseRevision(update.text('oldObjectId')),
    after: parseRevision(update.text('newObjectId')),
    changedFiles: [],
  };
}

// Gogs

/** True for a request that {@link parseGogsEvent} reads. It also has headers like those of GitHub. */
export const isGogsEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-Gogs-Event') !== '';

/** Reads an event of a Gogs repository. Throws UNAUTHENTICATED when its signature is wrong. */
export function parseGogsEvent(request: WebhookRequest, { secret }: Secret): PushEvent | OtherEvent {
  checkMethod(request);
  if (headerOf(request, 'X-Gogs-Event') !== 'push') throw invalid(NOT_WANTED);
  const body = contentOf(request);
  if (secret !== '') {
    const signature = headerOf(request, 'X-Gogs-Signature');
    if (signature === '') throw refused('missing X-Gogs-Signature Header');
    if (!isSignedWith(secret, body, signature)) throw refused('HMAC verification failed');
  }
  const payload = Payload.parse(body, 'gogs.PushPayload');
  const url = payload.text('repository', 'html_url');
  const event = pushEvent(payload, url, payload.text('repository', 'default_branch'));
  return payload.has('repository') ? event : OTHER;
}

// Bitbucket

/** True for a request that {@link parseBitbucketEvent} reads. */
export const isBitbucketEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-Hook-UUID') !== '';

/** Reads an event of a repository on bitbucket.org. Throws UNAUTHENTICATED when it comes from another hook. */
export function parseBitbucketEvent(request: WebhookRequest, { uuid }: { readonly uuid: string }): PushEvent {
  checkMethod(request);
  const event = headerOf(request, 'X-Event-Key');
  if (event === '') throw invalid('missing X-Event-Key Header');
  if (uuid !== '' && !isSameSecret(headerOf(request, 'X-Hook-UUID'), uuid))
    throw refused('UUID verification failed');
  if (event !== 'repo:push') throw invalid(NOT_WANTED);
  const payload = Payload.parse(contentOf(request), 'bitbucket.RepoPushPayload');
  const [change] = payload.list('push', 'changes');
  const [owner = '', slug = ''] = splitOnce(payload.text('repository', 'full_name'));
  // Bitbucket tells neither the changed files nor the default branch. Without a secret nobody asks for them, since then
  // everybody could cause requests that have the credentials of the repository.
  const isKnown = uuid !== '' && owner !== '' && slug !== '';
  return {
    type: 'push',
    repositoryUrl: payload.text('repository', 'links', 'html', 'href'),
    revision: change?.text('new', 'name') ?? '',
    touchedHead: true,
    isTag: false,
    before: change?.text('old', 'target', 'hash') ?? '',
    after: change?.text('new', 'target', 'hash') ?? '',
    changedFiles: [],
    ...(isKnown && { bitbucket: { kind: 'cloud', owner, slug } }),
  };
}

function splitOnce(text: string): string[] {
  const at = text.indexOf('/');
  return at === -1 ? [text] : [text.slice(0, at), text.slice(at + 1)];
}

/** True for a request that {@link parseBitbucketServerEvent} reads. */
export const isBitbucketServerEvent = (request: Pick<WebhookRequest, 'headers'>): boolean =>
  headerOf(request, 'X-Event-Key') !== '';

/** Reads an event of a repository on a Bitbucket Server. Throws UNAUTHENTICATED when its signature is wrong. */
export function parseBitbucketServerEvent(
  request: WebhookRequest,
  { secret }: Secret,
): PushEvent | OtherEvent {
  checkMethod(request);
  const event = headerOf(request, 'X-Event-Key');
  if (event === 'diagnostics:ping') return OTHER;
  if (event !== 'repo:refs_changed') throw invalid(NOT_WANTED);
  const body = contentOf(request);
  if (secret !== '') {
    const signature = headerOf(request, 'X-Hub-Signature');
    if (signature === '') throw refused('missing X-Hub-Signature Header');
    // The first seven characters are `sha256=`.
    if (!isSignedWith(secret, body, signature.slice(7))) throw refused('HMAC verification failed');
  }
  const payload = Payload.parse(body, 'bitbucketserver.RepositoryReferenceChangedPayload');
  const links = payload.loose('repository', 'links', 'clone');
  const urls = (name: string): string[] =>
    links.filter((link) => getString(link, 'name') === name).map((link) => getString(link, 'href'));
  const [http = ''] = urls('http');
  const [ssh = ''] = urls('ssh');
  if (http === '' && ssh === '') return OTHER;
  const [change] = payload.list('changes');
  const bitbucket: BitbucketRepository = {
    kind: 'server',
    owner: payload.text('repository', 'project', 'key'),
    slug: payload.text('repository', 'slug'),
  };
  return {
    type: 'push',
    repositoryUrl: http || ssh,
    ...(http !== '' && ssh !== '' && { otherUrl: ssh }),
    revision: parseRevision(change?.text('ref', 'id') ?? ''),
    touchedHead: true,
    isTag: false,
    before: change?.text('fromHash') ?? '',
    after: change?.text('toHash') ?? '',
    changedFiles: [],
    ...(secret !== '' && http !== '' && { bitbucket }),
  };
}
