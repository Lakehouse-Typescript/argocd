/** What the hydrator needs from the rest of Argo CD. */
import type { Application, ApplicationSpec, Repository, SourceHydrator } from '../api/types.ts';
import type { CommitService } from '../commit/types.ts';
import type { ApplicationWriter } from '../controller/application-writer.ts';
import type { LoadedManifests, ManifestQuery } from '../controller/manifests.ts';
import type { ProjectSource } from '../controller/ports.ts';
import type { Logger } from '../log.ts';
import type { RepoService } from '../repo/types.ts';

/** An application whose manifests are hydrated. */
export type HydratedApplication = Application & {
  spec: ApplicationSpec & { sourceHydrator: SourceHydrator };
};

export const isHydrated = (application: Application): application is HydratedApplication =>
  application.spec.sourceHydrator !== undefined;

/** Settings from `argocd-cm`. */
export interface HydratorSettings {
  getTrackingMethod(): string;
  getSourceHydratorCommitMessageTemplate(): string;
  getHydratorReadmeTemplate(): string;
  getCommitAuthorName(): string;
  getCommitAuthorEmail(): string;
}

/** Repositories with their credentials. */
export interface HydratorRepositories {
  /** The credentials to read; a repository without any when the URL is not known. */
  getRepository(url: string, project: string): Promise<Repository>;
  /** The credentials to push, from the secrets for writing; `undefined` when there are none. */
  getWriteRepository(url: string, project: string): Promise<Repository | undefined>;
}

/**
 * What to render. Without the versions of the cluster, because the same commit must give the same manifests whatever
 * state the cluster is in, and also when it cannot be reached.
 */
export type HydrationQuery = ManifestQuery & { sendRuntimeState: false };

/** Renders manifests, and finds out whether a new commit changes anything; `ManifestLoader` does that. */
export interface HydratorManifests {
  load(query: HydrationQuery): Promise<Pick<LoadedManifests, 'objects' | 'responses'>>;
  checkRevisions(query: HydrationQuery): Promise<{ revisions: string[]; haveChanges: boolean }>;
}

/** Options of `Hydrator`. */
export interface HydratorOptions {
  /** The applications that this controller is responsible for. */
  applications: () => Iterable<Application>;
  projects: ProjectSource;
  manifests: HydratorManifests;
  repositories: HydratorRepositories;
  settings: HydratorSettings;
  repoService: Pick<RepoService, 'getRevisionMetadata'>;
  commitService: CommitService;
  writer: Pick<ApplicationWriter, 'saveStatus' | 'consumeRequest' | 'patch'>;
  /** After this time a hydration that did not end is started again; the interval of regular refreshes. */
  refreshTimeoutMs: number;
  logger?: Logger;
}
