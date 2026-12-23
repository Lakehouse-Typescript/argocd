/** What conditions and templates can ask Argo CD about an application. */
import type {
  Application,
  AppProject,
  HelmOptions,
  HelmParameter,
  KustomizeOptions,
  Repository,
} from '../api/types.ts';
import { DEFAULT_PROJECT, sourceOf } from '../application/index.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import type { DirectoryAppSpec, HelmAppSpec, KustomizeAppSpec, RepoService } from '../repo/types.ts';

/** A commit as `repo.GetCommitMetadata` returns it. */
export interface CommitMetadata {
  message: string;
  author: string;
  date: Date;
  tags: readonly string[];
}

/** The source of an application as `repo.GetAppDetails` returns it. Only the part for its type is set. */
export interface AppDetails {
  /** `Helm`, `Kustomize`, `Directory` or `Plugin`. */
  type: string;
  helm?: HelmAppSpec | undefined;
  /** The Helm parameters of the application, which replace those of the chart. */
  helmParameterOverrides?: readonly HelmParameter[] | undefined;
  kustomize?: KustomizeAppSpec | undefined;
  directory?: DirectoryAppSpec | undefined;
}

/** Answers questions about applications. */
export interface ArgocdService {
  getCommitMetadata(
    repoUrl: string,
    revision: string,
    project: string,
    signal: AbortSignal,
  ): Promise<CommitMetadata>;
  getAppDetails(app: Application, signal: AbortSignal): Promise<AppDetails>;
  /** The project with this name. Rejects when there is none. */
  getAppProject(name: string, signal: AbortSignal): Promise<AppProject>;
}

/** Options of {@link RepoServerQueries}. */
export interface RepoServerQueriesOptions {
  repoServer: Pick<RepoService, 'getAppDetails' | 'getRevisionMetadata'>;
  database: {
    getRepository(url: string, project: string): Promise<Repository>;
    listHelmRepositories(): Promise<Repository[]>;
  };
  settings: { getKustomizeSettings(): KustomizeOptions; getHelmSettings(): HelmOptions };
  /** Reads a project of Argo CD's namespace, from a cache or from the API server. */
  getProject(name: string, signal: AbortSignal): Promise<AppProject>;
}

const PROJECT_TIMEOUT_MS = 5000;

/** Asks the repo server about repositories, with the credentials of Argo CD. */
export class RepoServerQueries implements ArgocdService {
  readonly #options: RepoServerQueriesOptions;

  constructor(options: RepoServerQueriesOptions) {
    this.#options = options;
  }

  async getCommitMetadata(
    repoUrl: string,
    revision: string,
    project: string,
    signal: AbortSignal,
  ): Promise<CommitMetadata> {
    const { database, repoServer } = this.#options;
    const repo = await database.getRepository(repoUrl, project);
    const { message, author, date, tags } = await repoServer.getRevisionMetadata(
      { repo, revision },
      { signal },
    );
    return { message: message ?? '', author: author ?? '', date: new Date(date ?? 0), tags: tags ?? [] };
  }

  async getAppDetails({ metadata, spec }: Application, signal: AbortSignal): Promise<AppDetails> {
    const { database, repoServer, settings } = this.#options;
    const source = sourceOf(spec);
    const [repo, repos] = await Promise.all([
      database.getRepository(source.repoURL, spec.project),
      database.listHelmRepositories(),
    ]);
    const query = {
      appName: metadata.name ?? '',
      repo,
      source,
      repos,
      kustomizeOptions: settings.getKustomizeSettings(),
      helmOptions: settings.getHelmSettings(),
    };
    const { type = '', helm, kustomize, directory } = await repoServer.getAppDetails(query, { signal });
    const helmParameterOverrides = source.helm?.parameters;
    return { type, helm, helmParameterOverrides, kustomize, directory };
  }

  async getAppProject(name: string, signal: AbortSignal): Promise<AppProject> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(PROJECT_TIMEOUT_MS)]);
    try {
      return await this.#options.getProject(name || DEFAULT_PROJECT, limited);
    } catch (error) {
      const code = isArgoError(error) ? error.code : 'INTERNAL';
      const message = `cannot get application project ${errorMessage(error)}`;
      throw new ArgoError(code, message, { cause: error });
    }
  }
}
