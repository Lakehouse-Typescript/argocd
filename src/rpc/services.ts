/**
 * The gRPC services of Argo CD as TypeScript interfaces.
 *
 * The same interface describes a client and an implementation; they differ in the last argument (`Extra`): clients take
 * optional {@link CallOptions}, implementations get a {@link ServerCall}.
 *
 * Generated from the .proto files of Argo CD v3.6.7 by scripts/rpc-schema-generator.go.txt; do not edit.
 */
import type {
  Application,
  ApplicationList,
  ApplicationSet,
  ApplicationSetList,
  ApplicationSetTree,
  ApplicationSetWatchEvent,
  ApplicationSpec,
  ApplicationTree,
  ApplicationWatchEvent,
  AppProject,
  AppProjectList,
  ChartDetails,
  Cluster,
  ClusterList,
  GnuPGPublicKey,
  GnuPGPublicKeyList,
  OCIMetadata,
  RepoCreds,
  RepoCredsList,
  Repository,
  RepositoryCertificateList,
  RepositoryList,
  RevisionMetadata,
} from '../api/types.ts';
import type {
  AppList,
  GitDirectoriesRequest,
  GitDirectoriesResponse,
  GitFilesRequest,
  GitFilesResponse,
  HelmChartsRequest,
  HelmChartsResponse,
  ListAppsRequest,
  ListRefsRequest,
  ManifestRequest,
  ManifestRequestWithFiles,
  ManifestResponse,
  OciDirectoriesRequest,
  OciDirectoriesResponse,
  OciFilesRequest,
  OciFilesResponse,
  PluginList,
  Refs,
  RepoAppDetailsResponse,
  RepoServerAppDetailsQuery,
  RepoServerRevisionChartDetailsRequest,
  RepoServerRevisionMetadataRequest,
  ResolveRevisionRequest,
  ResolveRevisionResponse,
  TestRepositoryRequest,
  TestRepositoryResponse,
  UpdateRevisionForPathsRequest,
  UpdateRevisionForPathsResponse,
} from '../repo/types.ts';
import type { CallOptions, ServerCall } from './call.ts';
import type {
  Account,
  AccountEmptyResponse,
  AccountsList,
  ApplicationCreateRequest,
  ApplicationDeleteRequest,
  ApplicationManifestQuery,
  ApplicationManifestQueryWithFilesWrapper,
  ApplicationPatchRequest,
  ApplicationPodLogsQuery,
  ApplicationQuery,
  ApplicationResourceDeleteRequest,
  ApplicationResourceEventsQuery,
  ApplicationResourcePatchRequest,
  ApplicationResourceRequest,
  ApplicationResourceResponse,
  ApplicationResponse,
  ApplicationRollbackRequest,
  ApplicationServerSideDiffQuery,
  ApplicationServerSideDiffResponse,
  ApplicationSetCreateRequest,
  ApplicationSetDeleteRequest,
  ApplicationSetGenerateRequest,
  ApplicationSetGenerateResponse,
  ApplicationSetGetQuery,
  ApplicationSetListQuery,
  ApplicationSetResponse,
  ApplicationSetTreeQuery,
  ApplicationSetWatchQuery,
  ApplicationSyncRequest,
  ApplicationSyncWindowsQuery,
  ApplicationSyncWindowsResponse,
  ApplicationUpdateRequest,
  ApplicationUpdateSpecRequest,
  AppStreamRequest,
  CanIRequest,
  CanIResponse,
  CheckPluginConfigurationResponse,
  ClusterCreateRequest,
  ClusterQuery,
  ClusterResponse,
  ClusterUpdateRequest,
  CmpManifestResponse,
  CommitHydratedManifestsRequest,
  CommitHydratedManifestsResponse,
  CreateTokenRequest,
  CreateTokenResponse,
  DeleteTokenRequest,
  DetailedProjectsResponse,
  EmptyResponse,
  EventList,
  GetAccountRequest,
  GetUserInfoRequest,
  GetUserInfoResponse,
  GlobalProjectsResponse,
  GnuPGPublicKeyCreateRequest,
  GnuPGPublicKeyCreateResponse,
  GnuPGPublicKeyQuery,
  GnuPGPublicKeyResponse,
  LinksResponse,
  ListAccountRequest,
  ListAppLinksRequest,
  ListProjectLinksRequest,
  LogEntry,
  ManagedResourcesResponse,
  OperationTerminateRequest,
  OperationTerminateResponse,
  ParametersAnnouncementResponse,
  ProjectCreateRequest,
  ProjectQuery,
  ProjectTokenCreateRequest,
  ProjectTokenDeleteRequest,
  ProjectTokenResponse,
  ProjectUpdateRequest,
  RepoAccessQuery,
  RepoAppDetailsQuery,
  RepoAppsQuery,
  RepoAppsResponse,
  RepoCreateRequest,
  RepoCredsCreateRequest,
  RepoCredsDeleteRequest,
  RepoCredsQuery,
  RepoCredsResponse,
  RepoCredsUpdateRequest,
  RepoQuery,
  RepoResponse,
  RepositoryCertificateCreateRequest,
  RepositoryCertificateQuery,
  RepositoryResponse,
  RepoUpdateRequest,
  ResourceActionRunRequest,
  ResourceActionRunRequestV2,
  ResourceActionsListResponse,
  ResourcesQuery,
  RevisionMetadataQuery,
  ServiceList,
  ServicesListRequest,
  SessionCreateRequest,
  SessionDeleteRequest,
  SessionResponse,
  Settings,
  SettingsPluginsResponse,
  SettingsQuery,
  SyncWindowsQuery,
  SyncWindowsResponse,
  TemplateList,
  TemplatesListRequest,
  TriggerList,
  TriggersListRequest,
  UpdatePasswordRequest,
  UpdatePasswordResponse,
  VersionMessage,
} from './messages.ts';

/** Last argument of a client method. */
export type ClientExtra = [options?: CallOptions];

/** Last argument of an implemented method. */
export type ServerExtra = [call: ServerCall];

/** Methods of the gRPC service `version.VersionService`. */
export interface VersionService<Extra extends unknown[] = ClientExtra> {
  /** Version returns version information of the API server */
  version(...extra: Extra): Promise<VersionMessage>;
}

/** Methods of the gRPC service `cluster.ClusterService`. */
export interface ClusterService<Extra extends unknown[] = ClientExtra> {
  /** List returns list of clusters */
  list(request: ClusterQuery, ...extra: Extra): Promise<ClusterList>;
  /** Create creates a cluster */
  create(request: ClusterCreateRequest, ...extra: Extra): Promise<Cluster>;
  /** Get returns a cluster by server address */
  get(request: ClusterQuery, ...extra: Extra): Promise<Cluster>;
  /** Update updates a cluster */
  update(request: ClusterUpdateRequest, ...extra: Extra): Promise<Cluster>;
  /** Delete deletes a cluster */
  delete(request: ClusterQuery, ...extra: Extra): Promise<ClusterResponse>;
  /** RotateAuth rotates the bearer token used for a cluster */
  rotateAuth(request: ClusterQuery, ...extra: Extra): Promise<ClusterResponse>;
  /** InvalidateCache invalidates cluster cache */
  invalidateCache(request: ClusterQuery, ...extra: Extra): Promise<Cluster>;
}

/** Methods of the gRPC service `application.ApplicationService`. */
export interface ApplicationService<Extra extends unknown[] = ClientExtra> {
  /** List returns list of applications */
  list(request: ApplicationQuery, ...extra: Extra): Promise<ApplicationList>;
  /** ListResourceEvents returns a list of event resources */
  listResourceEvents(request: ApplicationResourceEventsQuery, ...extra: Extra): Promise<EventList>;
  /** Watch returns stream of application change events */
  watch(request: ApplicationQuery, ...extra: Extra): AsyncIterable<ApplicationWatchEvent>;
  /** Create creates an application */
  create(request: ApplicationCreateRequest, ...extra: Extra): Promise<Application>;
  /** Get returns an application by name */
  get(request: ApplicationQuery, ...extra: Extra): Promise<Application>;
  /** Get returns sync windows of the application */
  getApplicationSyncWindows(
    request: ApplicationSyncWindowsQuery,
    ...extra: Extra
  ): Promise<ApplicationSyncWindowsResponse>;
  /** Get the meta-data (author, date, tags, message) for a specific revision of the application */
  revisionMetadata(request: RevisionMetadataQuery, ...extra: Extra): Promise<RevisionMetadata>;
  /** Get the chart metadata (description, maintainers, home) for a specific revision of the application */
  revisionChartDetails(request: RevisionMetadataQuery, ...extra: Extra): Promise<ChartDetails>;
  /** Get the chart metadata (description, maintainers, home) for a specific revision of the application */
  getOciMetadata(request: RevisionMetadataQuery, ...extra: Extra): Promise<OCIMetadata>;
  /** GetManifests returns application manifests */
  getManifests(request: ApplicationManifestQuery, ...extra: Extra): Promise<ManifestResponse>;
  /** GetManifestsWithFiles returns application manifests using provided files to generate them */
  getManifestsWithFiles(
    requests: AsyncIterable<ApplicationManifestQueryWithFilesWrapper>,
    ...extra: Extra
  ): Promise<ManifestResponse>;
  /** Update updates an application */
  update(request: ApplicationUpdateRequest, ...extra: Extra): Promise<Application>;
  /** UpdateSpec updates an application spec */
  updateSpec(request: ApplicationUpdateSpecRequest, ...extra: Extra): Promise<ApplicationSpec>;
  /** Patch patch an application */
  patch(request: ApplicationPatchRequest, ...extra: Extra): Promise<Application>;
  /** Delete deletes an application */
  delete(request: ApplicationDeleteRequest, ...extra: Extra): Promise<ApplicationResponse>;
  /** Sync syncs an application to its target state */
  sync(request: ApplicationSyncRequest, ...extra: Extra): Promise<Application>;
  /** ManagedResources returns list of managed resources */
  managedResources(request: ResourcesQuery, ...extra: Extra): Promise<ManagedResourcesResponse>;
  /** ServerSideDiff performs server-side diff calculation using dry-run apply */
  serverSideDiff(
    request: ApplicationServerSideDiffQuery,
    ...extra: Extra
  ): Promise<ApplicationServerSideDiffResponse>;
  /** ResourceTree returns resource tree */
  resourceTree(request: ResourcesQuery, ...extra: Extra): Promise<ApplicationTree>;
  /** Watch returns stream of application resource tree */
  watchResourceTree(request: ResourcesQuery, ...extra: Extra): AsyncIterable<ApplicationTree>;
  /** Rollback syncs an application to its target state */
  rollback(request: ApplicationRollbackRequest, ...extra: Extra): Promise<Application>;
  /** TerminateOperation terminates the currently running operation */
  terminateOperation(
    request: OperationTerminateRequest,
    ...extra: Extra
  ): Promise<OperationTerminateResponse>;
  /** GetResource returns single application resource */
  getResource(request: ApplicationResourceRequest, ...extra: Extra): Promise<ApplicationResourceResponse>;
  /** PatchResource patch single application resource */
  patchResource(
    request: ApplicationResourcePatchRequest,
    ...extra: Extra
  ): Promise<ApplicationResourceResponse>;
  /** ListResourceActions returns list of resource actions */
  listResourceActions(
    request: ApplicationResourceRequest,
    ...extra: Extra
  ): Promise<ResourceActionsListResponse>;
  /**
   * RunResourceAction runs a resource action
   *
   * Deprecated: use RunResourceActionV2 instead. This version does not support resource action parameters but is
   * maintained for backward compatibility. It will be removed in a future release.
   */
  runResourceAction(request: ResourceActionRunRequest, ...extra: Extra): Promise<ApplicationResponse>;
  /** RunResourceActionV2 runs a resource action with parameters */
  runResourceActionV2(request: ResourceActionRunRequestV2, ...extra: Extra): Promise<ApplicationResponse>;
  /** DeleteResource deletes a single application resource */
  deleteResource(request: ApplicationResourceDeleteRequest, ...extra: Extra): Promise<ApplicationResponse>;
  /** PodLogs returns stream of log entries for the specified pod. Pod */
  podLogs(request: ApplicationPodLogsQuery, ...extra: Extra): AsyncIterable<LogEntry>;
  /** ListLinks returns the list of all application deep links */
  listLinks(request: ListAppLinksRequest, ...extra: Extra): Promise<LinksResponse>;
  /** ListResourceLinks returns the list of all resource deep links */
  listResourceLinks(request: ApplicationResourceRequest, ...extra: Extra): Promise<LinksResponse>;
}

/** Methods of the gRPC service `applicationset.ApplicationSetService`. */
export interface ApplicationSetService<Extra extends unknown[] = ClientExtra> {
  /** Get returns an applicationset by name */
  get(request: ApplicationSetGetQuery, ...extra: Extra): Promise<ApplicationSet>;
  /** Generate generates */
  generate(request: ApplicationSetGenerateRequest, ...extra: Extra): Promise<ApplicationSetGenerateResponse>;
  /** List returns list of applicationset */
  list(request: ApplicationSetListQuery, ...extra: Extra): Promise<ApplicationSetList>;
  /** Create creates an applicationset */
  create(request: ApplicationSetCreateRequest, ...extra: Extra): Promise<ApplicationSet>;
  /** Delete deletes an application set */
  delete(request: ApplicationSetDeleteRequest, ...extra: Extra): Promise<ApplicationSetResponse>;
  /** ResourceTree returns resource tree */
  resourceTree(request: ApplicationSetTreeQuery, ...extra: Extra): Promise<ApplicationSetTree>;
  /** ListResourceEvents returns a list of event resources */
  listResourceEvents(request: ApplicationSetGetQuery, ...extra: Extra): Promise<EventList>;
  watch(request: ApplicationSetWatchQuery, ...extra: Extra): AsyncIterable<ApplicationSetWatchEvent>;
}

/** Methods of the gRPC service `notification.NotificationService`. */
export interface NotificationService<Extra extends unknown[] = ClientExtra> {
  /** List returns list of triggers */
  listTriggers(request: TriggersListRequest, ...extra: Extra): Promise<TriggerList>;
  /** List returns list of services */
  listServices(request: ServicesListRequest, ...extra: Extra): Promise<ServiceList>;
  /** List returns list of templates */
  listTemplates(request: TemplatesListRequest, ...extra: Extra): Promise<TemplateList>;
}

/** Methods of the gRPC service `repository.RepositoryService`. */
export interface RepositoryService<Extra extends unknown[] = ClientExtra> {
  /** List returns list of repos or repository credentials */
  list(request: RepoQuery, ...extra: Extra): Promise<RepositoryList>;
  /** Get returns a repository or its credentials */
  get(request: RepoQuery, ...extra: Extra): Promise<Repository>;
  /** GetWrite returns a repository or its write credentials */
  getWrite(request: RepoQuery, ...extra: Extra): Promise<Repository>;
  /** ListRepositories gets a list of all configured repositories */
  listRepositories(request: RepoQuery, ...extra: Extra): Promise<RepositoryList>;
  /** ListWriteRepositories gets a list of all configured write repositories */
  listWriteRepositories(request: RepoQuery, ...extra: Extra): Promise<RepositoryList>;
  listRefs(request: RepoQuery, ...extra: Extra): Promise<Refs>;
  listOciTags(request: RepoQuery, ...extra: Extra): Promise<Refs>;
  /** ListApps returns list of apps in the repo */
  listApps(request: RepoAppsQuery, ...extra: Extra): Promise<RepoAppsResponse>;
  /** GetAppDetails returns application details by given path */
  getAppDetails(request: RepoAppDetailsQuery, ...extra: Extra): Promise<RepoAppDetailsResponse>;
  /** GetHelmCharts returns list of helm charts in the specified repository */
  getHelmCharts(request: RepoQuery, ...extra: Extra): Promise<HelmChartsResponse>;
  /** Create creates a repo or a repo credential set */
  create(request: RepoCreateRequest, ...extra: Extra): Promise<Repository>;
  /** CreateRepository creates a new repository configuration */
  createRepository(request: RepoCreateRequest, ...extra: Extra): Promise<Repository>;
  /** CreateWriteRepository creates a new write repository configuration */
  createWriteRepository(request: RepoCreateRequest, ...extra: Extra): Promise<Repository>;
  /** Update updates a repo or repo credential set */
  update(request: RepoUpdateRequest, ...extra: Extra): Promise<Repository>;
  /** UpdateRepository updates a repository configuration */
  updateRepository(request: RepoUpdateRequest, ...extra: Extra): Promise<Repository>;
  /** UpdateWriteRepository updates a write repository configuration */
  updateWriteRepository(request: RepoUpdateRequest, ...extra: Extra): Promise<Repository>;
  /** Delete deletes a repository from the configuration */
  delete(request: RepoQuery, ...extra: Extra): Promise<RepoResponse>;
  /** DeleteRepository deletes a repository from the configuration */
  deleteRepository(request: RepoQuery, ...extra: Extra): Promise<RepoResponse>;
  /** DeleteWriteRepository deletes a write repository from the configuration */
  deleteWriteRepository(request: RepoQuery, ...extra: Extra): Promise<RepoResponse>;
  /** ValidateAccess validates access to a repository with given parameters */
  validateAccess(request: RepoAccessQuery, ...extra: Extra): Promise<RepoResponse>;
  /** ValidateWriteAccess validates write access to a repository with given parameters */
  validateWriteAccess(request: RepoAccessQuery, ...extra: Extra): Promise<RepoResponse>;
}

/** Methods of the gRPC service `repocreds.RepoCredsService`. */
export interface RepoCredsService<Extra extends unknown[] = ClientExtra> {
  /** ListRepositoryCredentials gets a list of all configured repository credential sets */
  listRepositoryCredentials(request: RepoCredsQuery, ...extra: Extra): Promise<RepoCredsList>;
  /** ListWriteRepositoryCredentials gets a list of all configured repository credential sets that have write access */
  listWriteRepositoryCredentials(request: RepoCredsQuery, ...extra: Extra): Promise<RepoCredsList>;
  /** CreateRepositoryCredentials creates a new repository credential set */
  createRepositoryCredentials(request: RepoCredsCreateRequest, ...extra: Extra): Promise<RepoCreds>;
  /** CreateWriteRepositoryCredentials creates a new repository credential set with write access */
  createWriteRepositoryCredentials(request: RepoCredsCreateRequest, ...extra: Extra): Promise<RepoCreds>;
  /** UpdateRepositoryCredentials updates a repository credential set */
  updateRepositoryCredentials(request: RepoCredsUpdateRequest, ...extra: Extra): Promise<RepoCreds>;
  /** UpdateWriteRepositoryCredentials updates a repository credential set with write access */
  updateWriteRepositoryCredentials(request: RepoCredsUpdateRequest, ...extra: Extra): Promise<RepoCreds>;
  /** DeleteRepositoryCredentials deletes a repository credential set from the configuration */
  deleteRepositoryCredentials(request: RepoCredsDeleteRequest, ...extra: Extra): Promise<RepoCredsResponse>;
  /** DeleteWriteRepositoryCredentials deletes a repository credential set with write access from the configuration */
  deleteWriteRepositoryCredentials(
    request: RepoCredsDeleteRequest,
    ...extra: Extra
  ): Promise<RepoCredsResponse>;
}

/** Methods of the gRPC service `session.SessionService`. */
export interface SessionService<Extra extends unknown[] = ClientExtra> {
  /** Get the current user's info */
  getUserInfo(request: GetUserInfoRequest, ...extra: Extra): Promise<GetUserInfoResponse>;
  /** Create a new JWT for authentication and set a cookie if using HTTP */
  create(request: SessionCreateRequest, ...extra: Extra): Promise<SessionResponse>;
  /** Delete an existing JWT cookie if using HTTP */
  delete(request: SessionDeleteRequest, ...extra: Extra): Promise<SessionResponse>;
}

/** Methods of the gRPC service `cluster.SettingsService`. */
export interface SettingsService<Extra extends unknown[] = ClientExtra> {
  /** Get returns Argo CD settings */
  get(request: SettingsQuery, ...extra: Extra): Promise<Settings>;
  /** Get returns Argo CD plugins */
  getPlugins(request: SettingsQuery, ...extra: Extra): Promise<SettingsPluginsResponse>;
}

/** Methods of the gRPC service `project.ProjectService`. */
export interface ProjectService<Extra extends unknown[] = ClientExtra> {
  /** Create a new project token */
  createToken(request: ProjectTokenCreateRequest, ...extra: Extra): Promise<ProjectTokenResponse>;
  /** Delete a new project token */
  deleteToken(request: ProjectTokenDeleteRequest, ...extra: Extra): Promise<EmptyResponse>;
  /** Create a new project */
  create(request: ProjectCreateRequest, ...extra: Extra): Promise<AppProject>;
  /** List returns list of projects */
  list(request: ProjectQuery, ...extra: Extra): Promise<AppProjectList>;
  /** GetDetailedProject returns a project that include project, global project and scoped resources by name */
  getDetailedProject(request: ProjectQuery, ...extra: Extra): Promise<DetailedProjectsResponse>;
  /** Get returns a project by name */
  get(request: ProjectQuery, ...extra: Extra): Promise<AppProject>;
  /** Get returns a virtual project by name */
  getGlobalProjects(request: ProjectQuery, ...extra: Extra): Promise<GlobalProjectsResponse>;
  /** Update updates a project */
  update(request: ProjectUpdateRequest, ...extra: Extra): Promise<AppProject>;
  /** Delete deletes a project */
  delete(request: ProjectQuery, ...extra: Extra): Promise<EmptyResponse>;
  /** ListEvents returns a list of project events */
  listEvents(request: ProjectQuery, ...extra: Extra): Promise<EventList>;
  /** GetSchedulesState returns true if there are any active sync syncWindows */
  getSyncWindowsState(request: SyncWindowsQuery, ...extra: Extra): Promise<SyncWindowsResponse>;
  /** ListLinks returns all deep links for the particular project */
  listLinks(request: ListProjectLinksRequest, ...extra: Extra): Promise<LinksResponse>;
}

/** Methods of the gRPC service `account.AccountService`. */
export interface AccountService<Extra extends unknown[] = ClientExtra> {
  /** CanI checks if the current account has permission to perform an action */
  canI(request: CanIRequest, ...extra: Extra): Promise<CanIResponse>;
  /** UpdatePassword updates an account's password to a new value */
  updatePassword(request: UpdatePasswordRequest, ...extra: Extra): Promise<UpdatePasswordResponse>;
  /** ListAccounts returns the list of accounts */
  listAccounts(request: ListAccountRequest, ...extra: Extra): Promise<AccountsList>;
  /** GetAccount returns an account */
  getAccount(request: GetAccountRequest, ...extra: Extra): Promise<Account>;
  /** CreateToken creates a token */
  createToken(request: CreateTokenRequest, ...extra: Extra): Promise<CreateTokenResponse>;
  /** DeleteToken deletes a token */
  deleteToken(request: DeleteTokenRequest, ...extra: Extra): Promise<AccountEmptyResponse>;
}

/** Methods of the gRPC service `certificate.CertificateService`. */
export interface CertificateService<Extra extends unknown[] = ClientExtra> {
  /** List all available repository certificates */
  listCertificates(request: RepositoryCertificateQuery, ...extra: Extra): Promise<RepositoryCertificateList>;
  /** Creates repository certificates on the server */
  createCertificate(
    request: RepositoryCertificateCreateRequest,
    ...extra: Extra
  ): Promise<RepositoryCertificateList>;
  /** Delete the certificates that match the RepositoryCertificateQuery */
  deleteCertificate(request: RepositoryCertificateQuery, ...extra: Extra): Promise<RepositoryCertificateList>;
}

/** Methods of the gRPC service `gpgkey.GPGKeyService`. */
export interface GPGKeyService<Extra extends unknown[] = ClientExtra> {
  /** List all available repository certificates */
  list(request: GnuPGPublicKeyQuery, ...extra: Extra): Promise<GnuPGPublicKeyList>;
  /** Get information about specified GPG public key from the server */
  get(request: GnuPGPublicKeyQuery, ...extra: Extra): Promise<GnuPGPublicKey>;
  /** Create one or more GPG public keys in the server's configuration */
  create(request: GnuPGPublicKeyCreateRequest, ...extra: Extra): Promise<GnuPGPublicKeyCreateResponse>;
  /** Delete specified GPG public key from the server's configuration */
  delete(request: GnuPGPublicKeyQuery, ...extra: Extra): Promise<GnuPGPublicKeyResponse>;
}

/** Methods of the gRPC service `repository.RepoServerService`. */
export interface RepoServerService<Extra extends unknown[] = ClientExtra> {
  /** GenerateManifest generates manifest for application in specified repo name and revision */
  generateManifest(request: ManifestRequest, ...extra: Extra): Promise<ManifestResponse>;
  /** GenerateManifestWithFiles generates manifest for application using provided tarball of files */
  generateManifestWithFiles(
    requests: AsyncIterable<ManifestRequestWithFiles>,
    ...extra: Extra
  ): Promise<ManifestResponse>;
  /** Returns a bool val if the repository is valid and has proper access */
  testRepository(request: TestRepositoryRequest, ...extra: Extra): Promise<TestRepositoryResponse>;
  /** Returns a valid revision */
  resolveRevision(request: ResolveRevisionRequest, ...extra: Extra): Promise<ResolveRevisionResponse>;
  /** Returns a list of refs (e.g. branches and tags) in the repo */
  listRefs(request: ListRefsRequest, ...extra: Extra): Promise<Refs>;
  /** Returns a list of oci tags in the repo */
  listOciTags(request: ListRefsRequest, ...extra: Extra): Promise<Refs>;
  /** ListApps returns a list of apps in the repo */
  listApps(request: ListAppsRequest, ...extra: Extra): Promise<AppList>;
  /** ListPlugins returns a list of cmp v2 plugins running as sidecar to reposerver */
  listPlugins(...extra: Extra): Promise<PluginList>;
  /** Generate manifest for application in specified repo name and revision */
  getAppDetails(request: RepoServerAppDetailsQuery, ...extra: Extra): Promise<RepoAppDetailsResponse>;
  /** Get the meta-data (author, date, tags, message) for a specific revision of the repo */
  getRevisionMetadata(request: RepoServerRevisionMetadataRequest, ...extra: Extra): Promise<RevisionMetadata>;
  /** Get the meta-data (author, date, tags, message) for a specific revision of the OCI image */
  getOciMetadata(request: RepoServerRevisionChartDetailsRequest, ...extra: Extra): Promise<OCIMetadata>;
  /** Get the chart details (author, date, tags, message) for a specific revision of the repo */
  getRevisionChartDetails(
    request: RepoServerRevisionChartDetailsRequest,
    ...extra: Extra
  ): Promise<ChartDetails>;
  /** GetHelmCharts returns list of helm charts in the specified repository */
  getHelmCharts(request: HelmChartsRequest, ...extra: Extra): Promise<HelmChartsResponse>;
  /** GetGitFiles returns a set of file paths and their contents for the given repo */
  getGitFiles(request: GitFilesRequest, ...extra: Extra): Promise<GitFilesResponse>;
  /** GetGitDirectories returns a set of directory paths for the given repo */
  getGitDirectories(request: GitDirectoriesRequest, ...extra: Extra): Promise<GitDirectoriesResponse>;
  /** GetOciFiles returns a set of file paths and their contents for the given OCI artifact */
  getOciFiles(request: OciFilesRequest, ...extra: Extra): Promise<OciFilesResponse>;
  /** GetOciDirectories returns a set of directory paths for the given OCI artifact */
  getOciDirectories(request: OciDirectoriesRequest, ...extra: Extra): Promise<OciDirectoriesResponse>;
  /** UpdateRevisionForPaths will compare two revisions and update the cache with the new revision if no changes are detected in the provided paths */
  updateRevisionForPaths(
    request: UpdateRevisionForPathsRequest,
    ...extra: Extra
  ): Promise<UpdateRevisionForPathsResponse>;
}

/** Methods of the gRPC service `CommitService`. */
export interface CommitService<Extra extends unknown[] = ClientExtra> {
  /** Commit commits hydrated manifests to a repository. */
  commitHydratedManifests(
    request: CommitHydratedManifestsRequest,
    ...extra: Extra
  ): Promise<CommitHydratedManifestsResponse>;
}

/** Methods of the gRPC service `plugin.ConfigManagementPluginService`. */
export interface ConfigManagementPluginService<Extra extends unknown[] = ClientExtra> {
  /**
   * GenerateManifests receive a stream containing a tgz archive with all required files necessary
   * to generate manifests
   */
  generateManifest(requests: AsyncIterable<AppStreamRequest>, ...extra: Extra): Promise<CmpManifestResponse>;
  /**
   * CheckPluginConfiguration is a pre-flight request  to check the plugin configuration
   * without sending the whole repo.
   */
  checkPluginConfiguration(...extra: Extra): Promise<CheckPluginConfigurationResponse>;
  /** MatchRepository returns whether or not the given application is supported by the plugin */
  matchRepository(requests: AsyncIterable<AppStreamRequest>, ...extra: Extra): Promise<RepositoryResponse>;
  /** GetParametersAnnouncement gets a list of parameter announcements for the given app */
  getParametersAnnouncement(
    requests: AsyncIterable<AppStreamRequest>,
    ...extra: Extra
  ): Promise<ParametersAnnouncementResponse>;
}

/** All services by their full gRPC name. */
export interface Services<Extra extends unknown[] = ClientExtra> {
  'version.VersionService': VersionService<Extra>;
  'cluster.ClusterService': ClusterService<Extra>;
  'application.ApplicationService': ApplicationService<Extra>;
  'applicationset.ApplicationSetService': ApplicationSetService<Extra>;
  'notification.NotificationService': NotificationService<Extra>;
  'repository.RepositoryService': RepositoryService<Extra>;
  'repocreds.RepoCredsService': RepoCredsService<Extra>;
  'session.SessionService': SessionService<Extra>;
  'cluster.SettingsService': SettingsService<Extra>;
  'project.ProjectService': ProjectService<Extra>;
  'account.AccountService': AccountService<Extra>;
  'certificate.CertificateService': CertificateService<Extra>;
  'gpgkey.GPGKeyService': GPGKeyService<Extra>;
  'repository.RepoServerService': RepoServerService<Extra>;
  CommitService: CommitService<Extra>;
  'plugin.ConfigManagementPluginService': ConfigManagementPluginService<Extra>;
}
