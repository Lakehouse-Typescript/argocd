/** What webhook requests tell, whoever has sent them. */

/** Somebody pushed to a branch or a tag. */
export interface PushEvent {
  readonly type: 'push';
  /** The page of the repository; a URL for cloning it for Azure DevOps and Bitbucket Server. */
  readonly repositoryUrl: string;
  /** Another URL of the same repository that applications may use. */
  readonly otherUrl?: string;
  /** The branch or tag without `refs/heads/` or `refs/tags/`. */
  readonly revision: string;
  /** True when the default branch has changed, or when the sender does not tell. */
  readonly touchedHead: boolean;
  /** True when GitLab says that a tag has changed. */
  readonly isTag: boolean;
  /** Commits before and after the push, as far as the sender names them. */
  readonly before: string;
  readonly after: string;
  /** Files that the commits add, change or remove. Empty when the sender does not tell. */
  readonly changedFiles: readonly string[];
  /** Where to ask for the changed files and the default branch, if the sender does not tell. */
  readonly bitbucket?: BitbucketRepository;
}

/** A repository as the API of Bitbucket names it. */
export interface BitbucketRepository {
  readonly kind: 'cloud' | 'server';
  /** The workspace, or the key of the project. */
  readonly owner: string;
  readonly slug: string;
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

export const OTHER: OtherEvent = { type: 'other' };

/** The last part of a ref: `feature/a` for `refs/heads/feature/a`. */
export function parseRevision(ref: string): string {
  const parts = ref.split('/');
  return parts.length > 2 ? parts.slice(2).join('/') : (parts.at(-1) ?? '');
}
