/** Webhook requests as the different senders make them. */
import { createHmac } from 'node:crypto';
import type { JsonObject } from '../../src/json/index.ts';
import type { WebhookSecrets } from '../../src/settings/index.ts';

/** A request; the body is in base64, so that it can have any bytes. */
export interface TestRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export const NO_SECRETS: WebhookSecrets = {
  github: '',
  dockerHub: '',
  gitlab: '',
  bitbucketUuid: '',
  bitbucketServer: '',
  gogs: '',
  harbor: '',
  azureDevOpsUsername: '',
  azureDevOpsPassword: '',
};

export const BEFORE = '63738bb582c8b540af7bcfc18f87c575c3ed66e0';
export const AFTER = 'd5c1ffa8e294bc18c639bfb4e0df499251034414';
export const REPOSITORY = 'https://git.example.com/team/guestbook';

/** What was pushed. */
export interface Push {
  ref?: string;
  files?: readonly string[];
  defaultBranch?: string;
  url?: string;
}

export function request(
  headers: Record<string, string>,
  body: unknown,
  rest: Partial<TestRequest> = {},
): TestRequest {
  const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
  return { method: 'POST', url: '/api/webhook', headers, body: bytes.toString('base64'), ...rest };
}

const commits = (files: readonly string[] = ['deploy/app.yaml']): JsonObject[] => [
  { id: AFTER, added: files.slice(0, 1), modified: files.slice(1, 2), removed: files.slice(2) },
];

export const gitHubPayload = ({
  ref = 'refs/heads/main',
  files,
  defaultBranch = 'main',
  url = REPOSITORY,
}: Push) => ({
  ref,
  before: BEFORE,
  after: AFTER,
  commits: commits(files),
  repository: { id: 1, name: 'guestbook', html_url: url, default_branch: defaultBranch },
});

export const gitHubPush = (push: Push = {}): TestRequest =>
  request({ 'X-GitHub-Event': 'push' }, gitHubPayload(push));

const gitLabPayload = ({
  ref = 'refs/heads/main',
  files,
  defaultBranch = 'main',
  url = REPOSITORY,
}: Push) => ({
  ref,
  before: BEFORE,
  after: AFTER,
  project: { id: 1, name: 'guestbook', web_url: url, default_branch: defaultBranch },
  commits: commits(files),
});

export const gitLabPush = (push: Push = {}): TestRequest =>
  request({ 'X-Gitlab-Event': 'Push Hook' }, { object_kind: 'push', ...gitLabPayload(push) });

export const gitLabTag = (push: Push = {}): TestRequest =>
  request({ 'X-Gitlab-Event': 'Tag Push Hook' }, { object_kind: 'tag_push', ...gitLabPayload(push) });

export const gitLabSystemHook = (kind: JsonObject, push: Push = {}): TestRequest =>
  request({ 'X-Gitlab-Event': 'System Hook' }, { ...gitLabPayload(push), ...kind });

export const gogsPush = (push: Push = {}): TestRequest =>
  request({ 'X-Gogs-Event': 'push', 'X-GitHub-Event': 'push' }, gitHubPayload(push));

export function azurePush({
  ref = 'refs/heads/main',
  defaultBranch = 'main',
  url = REPOSITORY,
}: Push = {}): TestRequest {
  const resource = {
    refUpdates: [{ name: ref, oldObjectId: BEFORE, newObjectId: AFTER }],
    repository: { name: 'guestbook', remoteUrl: url, defaultBranch: `refs/heads/${defaultBranch}` },
  };
  return request({ 'X-Vss-Activityid': 'abc' }, { eventType: 'git.push', resource });
}

export const BITBUCKET_UUID = 'abcd-efgh-ijkl-mnop';

/** `ref` is only the name of the branch or the tag. */
export function bitbucketPush(
  { ref = 'main', url = REPOSITORY }: Push = {},
  repository: JsonObject = {},
): TestRequest {
  const change = {
    new: { name: ref, target: { hash: AFTER } },
    old: { name: ref, target: { hash: BEFORE } },
  };
  return request(
    { 'X-Hook-UUID': BITBUCKET_UUID, 'X-Event-Key': 'repo:push' },
    {
      push: { changes: [change] },
      repository: {
        full_name: 'team/guestbook',
        name: 'Guestbook',
        links: { html: { href: url } },
        ...repository,
      },
    },
  );
}

export function bitbucketServerPush(
  { ref = 'refs/heads/main' }: Push = {},
  clone: unknown = [
    { name: 'http', href: `${REPOSITORY}.git` },
    { name: 'ssh', href: 'ssh://git@git.example.com:7999/team/guestbook.git' },
  ],
  slug = 'guestbook',
): TestRequest {
  return request(
    { 'X-Event-Key': 'repo:refs_changed' },
    {
      eventKey: 'repo:refs_changed',
      date: '2026-01-02T03:04:05+0000',
      repository: { slug, id: 84, name: slug, project: { key: 'TEAM', id: 84 }, links: { clone } },
      changes: [{ ref: { id: ref }, refId: ref, fromHash: BEFORE, toHash: AFTER, type: 'UPDATE' }],
    },
  );
}

export const gitHubPackage = (change: JsonObject = {}, detail: JsonObject = {}): TestRequest =>
  request(
    { 'X-GitHub-Event': 'package' },
    {
      action: 'published',
      package: {
        name: 'guestbook',
        package_type: 'container',
        owner: { login: 'team' },
        package_version: { container_metadata: { tag: { name: '1.2.0' } } },
        ...detail,
      },
      ...change,
    },
  );

export const HARBOR_SECRET = 'harbor-secret';

export const harborPush = (
  resources: unknown = [
    { digest: 'sha256:abc', tag: '1.2.0', resource_url: 'registry.example.com/team/guestbook:1.2.0' },
  ],
  repository: unknown = { name: 'guestbook', namespace: 'team', repo_full_name: 'team/guestbook' },
  type = 'PUSH_ARTIFACT',
): TestRequest =>
  request({ Authorization: HARBOR_SECRET }, { type, occur_at: 1, event_data: { resources, repository } });

export const DOCKER_HUB_SECRET = 'docker hub+secret';

export const dockerHubPush = (
  repository: unknown = { name: 'guestbook', namespace: 'team', repo_name: 'team/guestbook' },
  tag: unknown = '1.2.0',
): TestRequest =>
  request(
    {},
    { repository, push_data: { tag } },
    { url: `/api/webhook?type=dockerhub&secret=${encodeURIComponent(DOCKER_HUB_SECRET)}` },
  );

/** Adds a header with a signature of the body. */
export function signed(test: TestRequest, header: string, secret: string, prefix = ''): TestRequest {
  const signature = createHmac('sha256', secret).update(Buffer.from(test.body, 'base64')).digest('hex');
  return { ...test, headers: { ...test.headers, [header]: `${prefix}${signature}` } };
}

export const withHeaders = (test: TestRequest, headers: Record<string, string>): TestRequest => ({
  ...test,
  headers: { ...test.headers, ...headers },
});

export const withBody = (test: TestRequest, body: string): TestRequest => ({
  ...test,
  body: Buffer.from(body).toString('base64'),
});
