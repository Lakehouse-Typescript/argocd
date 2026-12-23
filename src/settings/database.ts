/** Clusters, repositories, credentials, certificates and keys: everything that Argo CD keeps in the cluster itself. */
import type { ApplicationDestination, AppProject, Cluster, RepoCreds, Repository } from '../api/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ProjectContext } from '../project/app-project.ts';
import { getDestinationCluster } from '../project/destinations.ts';
import { Certificates } from './certificates.ts';
import { Clusters, type LocalClusterInfo, readLocalCluster } from './clusters.ts';
import { GpgKeys } from './gpg-keys.ts';
import type { SettingsManager } from './manager.ts';
import { Repositories } from './repositories.ts';
import { wrapCause } from './status-error.ts';

/** Options of {@link Database.open}. */
export interface DatabaseOptions {
  /** Asks the cluster that Argo CD runs in for its version, such as `v1.37.0`. */
  readonly getServerVersion: (signal?: AbortSignal) => Promise<string>;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
}

/** Answers from memory; the objects are shared, so change copies only. Closing the settings store ends it as well. */
export class Database {
  readonly clusters: Clusters;
  /** Repositories and credentials for reading manifests. */
  readonly repositories: Repositories;
  /** Repositories and credentials for writing rendered manifests. */
  readonly writeRepositories: Repositories;
  readonly certificates: Certificates;
  readonly gpgKeys: GpgKeys;

  constructor(settings: SettingsManager, local: LocalClusterInfo = {}, logger: Logger = silentLogger) {
    this.clusters = new Clusters(settings, local, logger);
    this.repositories = new Repositories(settings, logger);
    this.writeRepositories = new Repositories(settings, logger, this.repositories);
    this.certificates = new Certificates(settings, logger);
    this.gpgKeys = new GpgKeys(settings);
  }

  /** Creates the database after a request for the version of the cluster that Argo CD runs in. */
  static async open(settings: SettingsManager, options: DatabaseOptions): Promise<Database> {
    const { getServerVersion, logger = silentLogger, signal } = options;
    return new Database(settings, await readLocalCluster(getServerVersion, logger, signal), logger);
  }

  /** See {@link Clusters.get}. */
  getCluster(server: string): Cluster {
    return this.clusters.get(server);
  }

  /** See {@link Clusters.idOf}. */
  getClusterId(server: string): string {
    return this.clusters.idOf(server);
  }

  /** See {@link Clusters.list}. */
  listClusters(): Cluster[] {
    return this.clusters.list();
  }

  /** See {@link Clusters.serversByName}. */
  getClusterServersByName(name: string): string[] {
    return this.clusters.serversByName(name);
  }

  /** See {@link Clusters.ofProject}. */
  getProjectClusters(project: string): Cluster[] {
    return this.clusters.ofProject(project);
  }

  /** The cluster of a destination. Throws when it names no cluster, or more than one. */
  async getDestinationCluster(destination: ApplicationDestination): Promise<Cluster> {
    return getDestinationCluster(destination, this);
  }

  /** See {@link Repositories.get}. */
  async getRepository(url: string, project: string): Promise<Repository> {
    return this.repositories.get(url, project);
  }

  /** The repository with the credentials to push to it. */
  async getWriteRepository(url: string, project: string): Promise<Repository> {
    return this.writeRepositories.get(url, project);
  }

  /** See {@link Repositories.ofProject}. */
  getProjectRepositories(project: string): Repository[] {
    return this.repositories.ofProject(project);
  }

  /** Chart repositories that have a name. */
  async listHelmRepositories(): Promise<Repository[]> {
    try {
      return this.repositories.list('helm').filter(({ name }) => name);
    } catch (error) {
      throw wrapCause('failed to list Helm repositories', error);
    }
  }

  /** Repositories with OCI artifacts. */
  async listOciRepositories(): Promise<Repository[]> {
    try {
      return this.repositories.list('oci');
    } catch (error) {
      throw wrapCause('failed to list OCI repositories', error);
    }
  }

  /** Credential templates for chart repositories. */
  async getAllHelmRepositoryCredentials(): Promise<RepoCreds[]> {
    return this.repositories.allCredentials('helm');
  }

  /** Credential templates for OCI artifacts. */
  async getAllOciRepositoryCredentials(): Promise<RepoCreds[]> {
    return this.repositories.allCredentials('oci');
  }
}

/** What the functions for projects need to know. `findProject` reads a cache of all projects. */
export const projectContext = (
  settings: SettingsManager,
  database: Database,
  findProject: (name: string) => AppProject | undefined,
  logger: Logger = silentLogger,
): ProjectContext => ({
  namespace: settings.store.namespace,
  findProject,
  getGlobalProjectsSettings: () => settings.getGlobalProjectsSettings(),
  getProjectRepositories: (project) => database.getProjectRepositories(project),
  getProjectClusters: (project) => database.getProjectClusters(project),
  logger,
});
