/**
 * The contract of the repo server: fetching sources and turning them into Kubernetes manifests.
 *
 * Requests and responses have the JSON field names of the original's `reposerver/repository/repository.proto`, so
 * they can be sent over the wire unchanged. `bytes` fields are `Uint8Array` here.
 */
import type {
  Application,
  ApplicationSource,
  ChartDetails,
  ConfigManagementPlugin,
  HelmFileParameter,
  HelmOptions,
  HelmParameter,
  KustomizeOptions,
  OCIMetadata,
  RefTarget,
  RepoCreds,
  Repository,
  RevisionMetadata,
  SourceIntegrity,
  SourceIntegrityCheckResult,
} from '../api/types.ts';

/** Options every repo server operation takes. */
export interface CallOptions {
  /** Aborts the operation: child processes are killed and connections closed. */
  signal?: AbortSignal;
}

/** A query for manifest generation. */
export interface ManifestRequest {
  repo: Repository;
  /** Revision to generate from; may still be a branch, tag or version range. */
  revision?: string;
  /** Ignores all caches and fetches again (a hard refresh). */
  noCache?: boolean;
  /** Label that carries the application name with label tracking. */
  appLabelKey?: string;
  /** Qualified name of the application the request is for. */
  appName?: string;
  /** Namespace of the application's destination. */
  namespace?: string;
  applicationSource: ApplicationSource;
  /** Repositories the application may use, e.g. for Helm dependencies. */
  repos?: Repository[];
  /** Deprecated in the original: plugins run as sidecars. */
  plugins?: ConfigManagementPlugin[];
  kustomizeOptions?: KustomizeOptions;
  /** Kubernetes version of the destination cluster. */
  kubeVersion?: string;
  /** API versions of the destination cluster, for rendering Helm charts. */
  apiVersions?: string[];
  /** Deprecated in the original: use `sourceIntegrity`. */
  verifySignature?: boolean;
  helmRepoCreds?: RepoCreds[];
  /** Resolves `revision` again instead of using the cached commit. */
  noRevisionCache?: boolean;
  /** `label`, `annotation` or `annotation+label`. */
  trackingMethod?: string;
  /** Source types that may be detected automatically; a missing type is enabled. */
  enabledSourceTypes?: Record<string, boolean>;
  helmOptions?: HelmOptions;
  hasMultipleSources?: boolean;
  /** Sources with a `ref`, by reference including the dollar sign (`$values`). */
  refSources?: Record<string, RefTarget>;
  /** Source repositories the project permits, for "not permitted" errors. */
  projectSourceRepos?: string[];
  projectName?: string;
  /** Value of the application's `argocd.argoproj.io/manifest-generate-paths` annotation. */
  annotationManifestGeneratePaths?: string;
  installationID?: string;
  /** Signature policies the source must meet before it is used. */
  sourceIntegrity?: SourceIntegrity;
}

/** Generated manifests. */
export interface ManifestResponse {
  /** One JSON document per resource. */
  manifests?: string[];
  namespace?: string;
  server?: string;
  /** The commit, chart version or digest the manifests were generated from. */
  revision?: string;
  sourceType?: string;
  /** Deprecated in the original: use `sourceIntegrityResult`. */
  verifyResult?: string;
  /** Commands that were run to generate the manifests. */
  commands?: string[];
  sourceIntegrityResult?: SourceIntegrityCheckResult;
}

/** Announces the size and SHA-256 checksum of a streamed tarball. */
export interface ManifestFileMetadata {
  checksum?: string;
  size?: number;
}

/** A piece of a streamed tarball. */
export interface ManifestFileChunk {
  chunk?: Uint8Array;
}

/** One message of a manifest request with files: first the request, then the metadata, then the chunks. */
export interface ManifestRequestWithFiles {
  request?: ManifestRequest;
  metadata?: ManifestFileMetadata;
  chunk?: ManifestFileChunk;
}

/** Asks whether a repository can be reached with its credentials. */
export interface TestRepositoryRequest {
  repo: Repository;
}

/** Result of a repository test; a repository that cannot be reached is an error instead. */
export interface TestRepositoryResponse {
  verifiedRepository?: boolean;
}

/** Asks which commit, chart version or digest a revision stands for. */
export interface ResolveRevisionRequest {
  repo: Repository;
  app: Application;
  ambiguousRevision?: string;
  /** Index of the source in a multi-source application. */
  sourceIndex?: number;
  noRevisionCache?: boolean;
}

/** A resolved revision. */
export interface ResolveRevisionResponse {
  revision?: string;
  /** The input and what it resolved to, for display: `main (6e3bb6e)`. */
  ambiguousRevision?: string;
}

/** Asks for the branches and tags of a repository. */
export interface ListRefsRequest {
  repo: Repository;
}

/** Named references of a repository. */
export interface Refs {
  branches?: string[];
  tags?: string[];
}

/** Asks for the applications found in a repository. */
export interface ListAppsRequest {
  repo: Repository;
  revision?: string;
  enabledSourceTypes?: Record<string, boolean>;
}

/** Application directories with their source type. */
export interface AppList {
  apps?: Record<string, string>;
}

/** A config management plugin that is running. */
export interface PluginInfo {
  name?: string;
}

/** All config management plugins that are running. */
export interface PluginList {
  items?: PluginInfo[];
}

/** Asks for the details of one application directory. */
export interface RepoServerAppDetailsQuery {
  repo: Repository;
  source: ApplicationSource;
  repos?: Repository[];
  kustomizeOptions?: KustomizeOptions;
  appName?: string;
  noCache?: boolean;
  noRevisionCache?: boolean;
  trackingMethod?: string;
  enabledSourceTypes?: Record<string, boolean>;
  helmOptions?: HelmOptions;
  refSources?: Record<string, RefTarget>;
}

/** Details of an application directory; only the field of its `type` is set. */
export interface RepoAppDetailsResponse {
  type?: string;
  helm?: HelmAppSpec;
  kustomize?: KustomizeAppSpec;
  directory?: DirectoryAppSpec;
  plugin?: PluginAppSpec;
}

/** What a Helm chart offers for configuration. */
export interface HelmAppSpec {
  name?: string;
  valueFiles?: string[];
  parameters?: HelmParameter[];
  /** Contents of `values.yaml`. */
  values?: string;
  fileParameters?: HelmFileParameter[];
}

/** What a kustomization offers for configuration. */
export interface KustomizeAppSpec {
  images?: string[];
}

/** Details of a plain directory: there are none. */
export type DirectoryAppSpec = Record<string, never>;

/** A parameter that a config management plugin accepts. */
export interface ParameterAnnouncement {
  name?: string;
  title?: string;
  tooltip?: string;
  required?: boolean;
  /** Type of the value or of its items; values are always sent as strings. */
  itemType?: string;
  /** `string` (the default), `array` or `map`. */
  collectionType?: string;
  /** Default value when the parameter is a string. */
  string?: string;
  /** Default value when the parameter is an array. */
  array?: string[];
  /** Default value when the parameter is a map. */
  map?: Record<string, string>;
}

/** What a config management plugin offers for configuration. */
export interface PluginAppSpec {
  parametersAnnouncement?: ParameterAnnouncement[];
}

/** Asks for author, date, tags and message of a commit. */
export interface RepoServerRevisionMetadataRequest {
  repo: Repository;
  revision?: string;
  /** Deprecated in the original: use `sourceIntegrity`. */
  checkSignature?: boolean;
  sourceIntegrity?: SourceIntegrity;
}

/** Asks for details of one version of a Helm chart or OCI image. */
export interface RepoServerRevisionChartDetailsRequest {
  repo: Repository;
  /** Name of the chart. */
  name?: string;
  revision?: string;
}

/** Asks for the charts of a Helm repository. */
export interface HelmChartsRequest {
  repo: Repository;
}

/** A Helm chart with its versions, as listed in the repository's index. */
export interface HelmChart {
  name?: string;
  versions?: string[];
}

/** The charts of a Helm repository. */
export interface HelmChartsResponse {
  items?: HelmChart[];
}

/** Asks for the files of a Git repository that match a glob. */
export interface GitFilesRequest {
  repo: Repository;
  submoduleEnabled?: boolean;
  revision?: string;
  /** Glob, relative to the root of the repository. */
  path?: string;
  /** Uses doublestar globs, where `*` does not cross directories. */
  NewGitFileGlobbingEnabled?: boolean;
  noRevisionCache?: boolean;
  /** Deprecated in the original: use `sourceIntegrity`. */
  verifyCommit?: boolean;
  sourceIntegrity?: SourceIntegrity;
}

/** File contents by path. */
export interface GitFilesResponse {
  map?: Record<string, Uint8Array>;
}

/** Asks for the directories of a Git repository. */
export interface GitDirectoriesRequest {
  repo: Repository;
  submoduleEnabled?: boolean;
  revision?: string;
  noRevisionCache?: boolean;
  /** Deprecated in the original: use `sourceIntegrity`. */
  verifyCommit?: boolean;
  sourceIntegrity?: SourceIntegrity;
}

/** Directory paths, relative to the root of the repository. */
export interface GitDirectoriesResponse {
  paths?: string[];
}

/** Asks for the files of an OCI artifact that match a glob. */
export interface OciFilesRequest {
  repo: Repository;
  revision?: string;
  glob?: string;
  noRevisionCache?: boolean;
}

/** File contents by path. */
export interface OciFilesResponse {
  files?: Record<string, Uint8Array>;
}

/** Asks for the directories of an OCI artifact. */
export interface OciDirectoriesRequest {
  repo: Repository;
  revision?: string;
  noRevisionCache?: boolean;
}

/** Directory paths, relative to the root of the artifact. */
export interface OciDirectoriesResponse {
  paths?: string[];
}

/** Asks whether the paths of an application changed between two revisions. */
export interface UpdateRevisionForPathsRequest {
  repo: Repository;
  appLabelKey?: string;
  appName?: string;
  namespace?: string;
  applicationSource: ApplicationSource;
  trackingMethod?: string;
  refSources?: Record<string, RefTarget>;
  kubeVersion?: string;
  apiVersions?: string[];
  hasMultipleSources?: boolean;
  /** Revision of the last sync. */
  syncedRevision?: string;
  /** Revision to compare with it. */
  revision?: string;
  /** Paths to look at, from the manifest-generate-paths annotation. */
  paths?: string[];
  noRevisionCache?: boolean;
  installationID?: string;
  syncedRefSources?: Record<string, RefTarget>;
  sourceIntegrity?: SourceIntegrity;
}

/** Result of {@link RepoService.updateRevisionForPaths}. */
export interface UpdateRevisionForPathsResponse {
  /** False when nothing relevant changed; the cached manifests are then valid for the new revision too. */
  changes?: boolean;
  revision?: string;
}

/** The operations of the repo server. `RepoServer` implements them in process; a gRPC client can do so remotely. */
export interface RepoService {
  /** Generates the manifests of one application source. */
  generateManifest(request: ManifestRequest, options?: CallOptions): Promise<ManifestResponse>;
  /** Generates manifests from a tarball that the caller streams, e.g. from a local directory. */
  generateManifestWithFiles(
    parts: AsyncIterable<ManifestRequestWithFiles>,
    options?: CallOptions,
  ): Promise<ManifestResponse>;
  /** Checks that a repository can be reached with its credentials. */
  testRepository(request: TestRepositoryRequest, options?: CallOptions): Promise<TestRepositoryResponse>;
  /** Resolves a branch, tag or version range to a commit SHA, chart version or digest. */
  resolveRevision(request: ResolveRevisionRequest, options?: CallOptions): Promise<ResolveRevisionResponse>;
  /** Lists the branches and tags of a Git repository. */
  listRefs(request: ListRefsRequest, options?: CallOptions): Promise<Refs>;
  /** Lists the tags of an OCI repository. */
  listOciTags(request: ListRefsRequest, options?: CallOptions): Promise<Refs>;
  /** Finds the application directories of a Git repository. */
  listApps(request: ListAppsRequest, options?: CallOptions): Promise<AppList>;
  /** Lists the config management plugins that are running. */
  listPlugins(options?: CallOptions): Promise<PluginList>;
  /** Tells what an application source offers for configuration. */
  getAppDetails(request: RepoServerAppDetailsQuery, options?: CallOptions): Promise<RepoAppDetailsResponse>;
  /** Author, date, tags and message of a commit. */
  getRevisionMetadata(
    request: RepoServerRevisionMetadataRequest,
    options?: CallOptions,
  ): Promise<RevisionMetadata>;
  /** Annotations of an OCI image. */
  getOciMetadata(request: RepoServerRevisionChartDetailsRequest, options?: CallOptions): Promise<OCIMetadata>;
  /** Description, home page and maintainers of a chart version. */
  getRevisionChartDetails(
    request: RepoServerRevisionChartDetailsRequest,
    options?: CallOptions,
  ): Promise<ChartDetails>;
  /** Lists the charts of a Helm repository. */
  getHelmCharts(request: HelmChartsRequest, options?: CallOptions): Promise<HelmChartsResponse>;
  /** Reads the files of a Git repository that match a glob. */
  getGitFiles(request: GitFilesRequest, options?: CallOptions): Promise<GitFilesResponse>;
  /** Lists the directories of a Git repository, without hidden ones. */
  getGitDirectories(request: GitDirectoriesRequest, options?: CallOptions): Promise<GitDirectoriesResponse>;
  /** Reads the files of an OCI artifact that match a glob. */
  getOciFiles(request: OciFilesRequest, options?: CallOptions): Promise<OciFilesResponse>;
  /** Lists the directories of an OCI artifact. */
  getOciDirectories(request: OciDirectoriesRequest, options?: CallOptions): Promise<OciDirectoriesResponse>;
  /** Moves cached manifests to a new revision when none of the given paths changed in between. */
  updateRevisionForPaths(
    request: UpdateRevisionForPathsRequest,
    options?: CallOptions,
  ): Promise<UpdateRevisionForPathsResponse>;
}
