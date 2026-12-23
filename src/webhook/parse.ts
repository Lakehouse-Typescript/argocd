/** Finds out who has sent a webhook request, and reads it. */
import type { WebhookSecrets } from '../settings/index.ts';
import type { WebhookEvent } from './events.ts';
import {
  isAzureDevOpsEvent,
  isBitbucketEvent,
  isBitbucketServerEvent,
  isGitHubEvent,
  isGitLabEvent,
  isGogsEvent,
  parseAzureDevOpsEvent,
  parseBitbucketEvent,
  parseBitbucketServerEvent,
  parseGitHubEvent,
  parseGitLabEvent,
  parseGogsEvent,
} from './providers.ts';
import {
  isDockerHubEvent,
  isGitHubPackageEvent,
  isHarborEvent,
  parseDockerHubEvent,
  parseGitHubPackageEvent,
  parseHarborEvent,
} from './registries.ts';
import type { WebhookRequest } from './request.ts';

/** Reads the requests of one kind of sender. */
export interface WebhookSender {
  readonly name: string;
  /** True for a registry with images rather than a host of Git repositories. */
  readonly isRegistry: boolean;
  /** Throws UNAUTHENTICATED when the request does not have the secret, and INVALID_ARGUMENT when it makes no sense. */
  parse(request: WebhookRequest): WebhookEvent;
}

/** Finds the sender of a request by its headers and its address; `undefined` when it is none that we know. */
export function webhookSenderOf(
  request: Pick<WebhookRequest, 'headers' | 'url'>,
  secrets: WebhookSecrets,
): WebhookSender | undefined {
  const sender = (name: string, parse: WebhookSender['parse'], isRegistry = false): WebhookSender => ({
    name,
    isRegistry,
    parse,
  });
  const { azureDevOpsUsername: username, azureDevOpsPassword: password } = secrets;
  const harbor = { secret: secrets.harbor };
  const dockerHub = { secret: secrets.dockerHub };
  if (isAzureDevOpsEvent(request))
    return sender('Azure DevOps', (full) => parseAzureDevOpsEvent(full, { username, password }));
  // Gogs sends headers of GitHub as well.
  if (isGogsEvent(request)) return sender('Gogs', (full) => parseGogsEvent(full, { secret: secrets.gogs }));
  if (isGitHubEvent(request))
    return sender('GitHub', (full) => parseGitHubEvent(full, { secret: secrets.github }));
  if (isGitLabEvent(request))
    return sender('GitLab', (full) => parseGitLabEvent(full, { secret: secrets.gitlab }));
  if (isBitbucketEvent(request))
    return sender('Bitbucket', (full) => parseBitbucketEvent(full, { uuid: secrets.bitbucketUuid }));
  if (isBitbucketServerEvent(request))
    return sender('Bitbucket Server', (full) =>
      parseBitbucketServerEvent(full, { secret: secrets.bitbucketServer }),
    );
  if (isHarborEvent(request, harbor)) return sender('Harbor', parseHarborEvent, true);
  if (isGitHubPackageEvent(request))
    return sender('GHCR', (full) => parseGitHubPackageEvent(full, { secret: secrets.github }), true);
  if (isDockerHubEvent(request, dockerHub))
    return sender('Docker Hub', (full) => parseDockerHubEvent(full, dockerHub), true);
  return undefined;
}

/** Reads a webhook request; `undefined` when nobody that we know has sent it. Throws like {@link WebhookSender.parse}. */
export const parseWebhook = (request: WebhookRequest, secrets: WebhookSecrets): WebhookEvent | undefined =>
  webhookSenderOf(request, secrets)?.parse(request);
