/** Reads what container registries send when somebody has pushed an image or a chart. */
import { wrapError } from '../errors.ts';
import { parseUrl } from '../gotemplate/url.ts';
import { OTHER, type OtherEvent, type RegistryEvent } from './events.ts';
import { Payload } from './payload.ts';
import {
  headerOf,
  invalid,
  isSameSecret,
  isSignedWith,
  parameterOf,
  refused,
  type WebhookRequest,
} from './request.ts';

type Secret = { readonly secret: string };
type Headers = Pick<WebhookRequest, 'headers'>;

/** True for a request that {@link parseGitHubPackageEvent} reads. */
export const isGitHubPackageEvent = (request: Headers): boolean =>
  headerOf(request, 'X-GitHub-Event') === 'package';

/**
 * Reads an event of the GitHub container registry. It tells nothing unless a tag of an image has been published. Throws
 * UNAUTHENTICATED when its signature is wrong.
 */
export function parseGitHubPackageEvent(
  request: WebhookRequest,
  { secret }: Secret,
): RegistryEvent | OtherEvent {
  const { body } = request;
  if (secret !== '') {
    const signature = headerOf(request, 'X-Hub-Signature-256');
    if (signature === '') throw refused('HMAC verification failed: missing X-Hub-Signature-256 header');
    const isValid = signature.startsWith('sha256=') && isSignedWith(secret, body, signature.slice(7));
    if (!isValid) throw refused('HMAC verification failed: signature mismatch');
  }
  return withContext('failed to unmarshal GHCR webhook payload', () => {
    const payload = Payload.parse(body, 'webhook.GHCRPayload');
    const tag = payload.text('package', 'package_version', 'container_metadata', 'tag', 'name');
    const owner = payload.text('package', 'owner', 'login');
    const repository = `${owner}/${payload.text('package', 'name')}`;
    const isContainer = payload.text('package', 'package_type').toLowerCase() === 'container';
    const isPublished = payload.text('action') === 'published';
    if (!isPublished || !isContainer || tag === '') return OTHER;
    return { type: 'registry', registry: 'ghcr.io', repository, tag };
  });
}

/**
 * True for a request that {@link parseHarborEvent} reads: Harbor can only be recognized by the secret that it sends.
 * Without a secret its events are not accepted.
 */
export function isHarborEvent(request: Headers, { secret }: Secret): boolean {
  const sent = headerOf(request, 'Authorization');
  return secret !== '' && sent !== '' && isSameSecret(sent, secret);
}

/** Reads an event of a Harbor registry. It tells nothing unless something with a tag has been pushed. */
export function parseHarborEvent({ body }: WebhookRequest): RegistryEvent | OtherEvent {
  return withContext('harbor webhook', () => {
    const payload = Payload.parse(body, 'webhook.HarborPayload');
    if (payload.text('type') !== 'PUSH_ARTIFACT') return OTHER;
    for (const resource of payload.list('event_data', 'resources')) {
      const tag = resource.text('tag');
      const registry = hostOfResource(resource.text('resource_url'));
      if (tag === '' || registry === '') continue;
      return { type: 'registry', registry, repository: harborRepository(payload), tag };
    }
    return OTHER;
  });
}

function harborRepository(payload: Payload): string {
  const field = (name: string): string => payload.text('event_data', 'repository', name);
  const fullName = field('repo_full_name');
  if (fullName !== '') return fullName;
  const [namespace, name] = [field('namespace'), field('name')];
  if (namespace !== '' && name !== '') return `${namespace}/${name}`;
  throw invalid('repository name cannot be determined (repo_full_name, namespace, and name are all empty)');
}

/** The host in `registry.example.com/project/image:tag`; empty when there is none. */
function hostOfResource(url: string): string {
  try {
    const { host, path } = parseUrl(url.includes('://') ? url : `oci://${url}`);
    return path === '' || path === '/' ? '' : host;
  } catch {
    return '';
  }
}

/**
 * True for a request that {@link parseDockerHubEvent} reads: Docker Hub can only be recognized by a parameter that the
 * administrator adds to the address. Without a secret its events are not accepted.
 */
export const isDockerHubEvent = (request: Pick<WebhookRequest, 'url'>, { secret }: Secret): boolean =>
  secret !== '' && parameterOf(request, 'type') === 'dockerhub';

/**
 * Reads an event of Docker Hub, which signs nothing: the secret is in the address, or a proxy moves it to the
 * `Authorization` header. Throws UNAUTHENTICATED when it is wrong.
 */
export function parseDockerHubEvent(request: WebhookRequest, { secret }: Secret): RegistryEvent | OtherEvent {
  if (request.method !== 'POST') throw invalid(`unexpected method "${request.method}" for DockerHub webhook`);
  const header = headerOf(request, 'Authorization');
  const isValid =
    header === ''
      ? isSameSecret(parameterOf(request, 'secret'), secret, 'utf8')
      : isSameSecret(header, secret);
  if (secret === '' || !isValid)
    throw refused('secret verification failed: invalid DockerHub webhook secret');
  return withContext('failed to unmarshal DockerHub webhook payload', () => {
    const payload = Payload.parse(request.body, 'webhook.dockerHubPayload');
    const tag = payload.text('push_data', 'tag');
    const [namespace, name] = [payload.text('repository', 'namespace'), payload.text('repository', 'name')];
    const parts = name === '' ? [] : [namespace, name].filter((part) => part !== '');
    const repository = payload.text('repository', 'repo_name') || parts.join('/');
    if (repository === '' || tag === '') return OTHER;
    // The images that Docker publishes itself come without their namespace.
    const fullName = repository.includes('/') ? repository : `library/${repository}`;
    return { type: 'registry', registry: 'docker.io', repository: fullName, tag };
  });
}

function withContext<T>(context: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw wrapError(context, error);
  }
}
