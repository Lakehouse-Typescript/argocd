/**
 * Messages of the gRPC services that are not API objects or part of the repo server's contract.
 *
 * Generated from the .proto files of Argo CD v3.6.7 by scripts/rpc-schema-generator.go.txt; do not edit.
 */
import type {
  Application,
  ApplicationSet,
  ApplicationSource,
  ApplicationSpec,
  AppProject,
  Cluster,
  ConfigManagementPlugin,
  GnuPGPublicKey,
  GnuPGPublicKeyList,
  Info,
  InlineSyncWindow,
  KnownTypeField,
  KustomizeOptions,
  ListMeta,
  RepoCreds,
  Repository,
  RepositoryCertificateList,
  ResourceAction,
  ResourceDiff,
  RetryStrategy,
  RevisionMetadata,
  SyncOperationResource,
  SyncStrategy,
} from '../api/types.ts';
import type { ObjectMeta } from '../kube/types.ts';
import type { ParameterAnnouncement } from '../repo/types.ts';

/** VersionMessage represents version of the Argo CD API server */
export interface VersionMessage {
  Version?: string;
  BuildDate?: string;
  GitCommit?: string;
  GitTag?: string;
  GitTreeState?: string;
  GoVersion?: string;
  Compiler?: string;
  Platform?: string;
  KustomizeVersion?: string;
  HelmVersion?: string;
  KubectlVersion?: string;
  JsonnetVersion?: string;
  ExtraBuildInfo?: string;
}

/** ClusterQuery is a query for cluster resources */
export interface ClusterQuery {
  server?: string;
  name?: string;
  id?: ClusterID;
}

/** Message `cluster.ClusterCreateRequest`. */
export interface ClusterCreateRequest {
  cluster?: Cluster;
  upsert?: boolean;
}

/** Message `cluster.ClusterUpdateRequest`. */
export interface ClusterUpdateRequest {
  cluster?: Cluster;
  updatedFields?: string[];
  id?: ClusterID;
}

/** Message `cluster.ClusterResponse`. */
export type ClusterResponse = Record<string, never>;

/**
 * ApplicationQuery is a query for application resources. When getting multiple applications, the "projects" field acts
 * as a filter. When getting a single application, you may specify either zero or one project. If you specify zero
 * projects, the application will be returned regardless of which project it belongs to (assuming you have access). If
 * you specify one project, the application will only be returned if it exists and belongs to the specified project.
 * Otherwise you will receive a 404.
 */
export interface ApplicationQuery {
  /** the application's name */
  name?: string;
  /** forces application reconciliation if set to 'hard' */
  refresh?: string;
  /** the project names to restrict returned list applications */
  projects?: string[];
  /** when specified with a watch call, shows changes that occur after that particular version of a resource. */
  resourceVersion?: string;
  /** the selector to restrict returned list to applications only with matched labels */
  selector?: string;
  /** the repoURL to restrict returned list applications */
  repo?: string;
  /** the application's namespace */
  appNamespace?: string;
  /** the project names to restrict returned list applications (legacy name for backwards-compatibility) */
  project?: string[];
  /** the application names to restrict returned list applications (used by the UI favorites filter). An entry may be qualified as 'namespace/name' to match only the application in that namespace */
  names?: string[];
}

/** ApplicationEventsQuery is a query for application resource events */
export interface ApplicationResourceEventsQuery {
  name: string;
  resourceNamespace?: string;
  resourceName?: string;
  resourceUID?: string;
  appNamespace?: string;
  project?: string;
}

/**
 * EventList is a list of Argo CD Event messages. It mirrors corev1.EventList
 * field-for-field but is defined in Argo CD's apiclient package to avoid
 * pulling Kubernetes protobuf types into the public gRPC surface.
 */
export interface EventList {
  /** Standard list metadata. */
  metadata: ListMeta;
  /** List of events. */
  items: Event[] | null;
}

/** Message `application.ApplicationCreateRequest`. */
export interface ApplicationCreateRequest {
  application: Application;
  upsert?: boolean;
  validate?: boolean;
}

/** Message `application.ApplicationSyncWindowsQuery`. */
export interface ApplicationSyncWindowsQuery {
  name: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ApplicationSyncWindowsResponse`. */
export interface ApplicationSyncWindowsResponse {
  activeWindows?: ApplicationSyncWindow[];
  assignedWindows?: ApplicationSyncWindow[];
  canSync: boolean;
}

/** Message `application.RevisionMetadataQuery`. */
export interface RevisionMetadataQuery {
  /** the application's name */
  name: string;
  /** the revision of the app */
  revision: string;
  /** the application's namespace */
  appNamespace?: string;
  project?: string;
  /** source index (for multi source apps) */
  sourceIndex?: number;
  /** versionId from historical data (for multi source apps) */
  versionId?: number;
}

/** ManifestQuery is a query for manifest resources */
export interface ApplicationManifestQuery {
  name: string;
  revision?: string;
  appNamespace?: string;
  project?: string;
  sourcePositions?: number[];
  revisions?: string[];
  noCache?: boolean;
}

/** Message `application.ApplicationManifestQueryWithFilesWrapper`. */
export interface ApplicationManifestQueryWithFilesWrapper {
  query?: ApplicationManifestQueryWithFiles;
  chunk?: FileChunk;
}

/** Message `application.ApplicationUpdateRequest`. */
export interface ApplicationUpdateRequest {
  application: Application;
  validate?: boolean;
  project?: string;
}

/** ApplicationUpdateSpecRequest is a request to update application spec */
export interface ApplicationUpdateSpecRequest {
  name: string;
  spec: ApplicationSpec;
  validate?: boolean;
  appNamespace?: string;
  project?: string;
}

/** ApplicationPatchRequest is a request to patch an application */
export interface ApplicationPatchRequest {
  name: string;
  patch: string;
  patchType: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ApplicationDeleteRequest`. */
export interface ApplicationDeleteRequest {
  name: string;
  cascade?: boolean;
  propagationPolicy?: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ApplicationResponse`. */
export type ApplicationResponse = Record<string, never>;

/** ApplicationSyncRequest is a request to apply the config state to live state */
export interface ApplicationSyncRequest {
  name: string;
  revision?: string;
  dryRun?: boolean;
  prune?: boolean;
  strategy?: SyncStrategy;
  resources?: SyncOperationResource[];
  manifests?: string[];
  infos?: Info[];
  retryStrategy?: RetryStrategy;
  syncOptions?: SyncOptions;
  appNamespace?: string;
  project?: string;
  sourcePositions?: number[];
  revisions?: string[];
}

/** Message `application.ResourcesQuery`. */
export interface ResourcesQuery {
  applicationName: string;
  namespace?: string;
  name?: string;
  version?: string;
  group?: string;
  kind?: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ManagedResourcesResponse`. */
export interface ManagedResourcesResponse {
  items?: ResourceDiff[];
}

/** Message `application.ApplicationServerSideDiffQuery`. */
export interface ApplicationServerSideDiffQuery {
  appName: string;
  appNamespace?: string;
  project?: string;
  liveResources?: ResourceDiff[];
  targetManifests?: string[];
}

/** Message `application.ApplicationServerSideDiffResponse`. */
export interface ApplicationServerSideDiffResponse {
  items?: ResourceDiff[];
  modified: boolean;
}

/** Message `application.ApplicationRollbackRequest`. */
export interface ApplicationRollbackRequest {
  name: string;
  id: number;
  dryRun?: boolean;
  prune?: boolean;
  appNamespace?: string;
  project?: string;
}

/** Message `application.OperationTerminateRequest`. */
export interface OperationTerminateRequest {
  name: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.OperationTerminateResponse`. */
export type OperationTerminateResponse = Record<string, never>;

/** Message `application.ApplicationResourceRequest`. */
export interface ApplicationResourceRequest {
  name: string;
  namespace?: string;
  resourceName: string;
  version: string;
  group?: string;
  kind: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ApplicationResourceResponse`. */
export interface ApplicationResourceResponse {
  manifest: string;
}

/** Message `application.ApplicationResourcePatchRequest`. */
export interface ApplicationResourcePatchRequest {
  name: string;
  namespace?: string;
  resourceName: string;
  version: string;
  group?: string;
  kind: string;
  patch: string;
  patchType: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ResourceActionsListResponse`. */
export interface ResourceActionsListResponse {
  actions?: ResourceAction[];
}

/**
 * ResourceActionRunRequest is a request to run a resource action.
 * This message is deprecated and replaced by ResourceActionRunRequestV2.
 *
 * Deprecated: Do not use.
 */
export interface ResourceActionRunRequest {
  name: string;
  namespace?: string;
  resourceName: string;
  version: string;
  group?: string;
  kind: string;
  action: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ResourceActionRunRequestV2`. */
export interface ResourceActionRunRequestV2 {
  name: string;
  namespace?: string;
  resourceName: string;
  version: string;
  group?: string;
  kind: string;
  action: string;
  appNamespace?: string;
  project?: string;
  resourceActionParameters?: ResourceActionParameters[];
}

/** Message `application.ApplicationResourceDeleteRequest`. */
export interface ApplicationResourceDeleteRequest {
  name: string;
  namespace?: string;
  resourceName: string;
  version: string;
  group?: string;
  kind: string;
  force?: boolean;
  orphan?: boolean;
  appNamespace?: string;
  project?: string;
}

/** Message `application.ApplicationPodLogsQuery`. */
export interface ApplicationPodLogsQuery {
  name: string;
  namespace?: string;
  podName?: string;
  container?: string;
  sinceSeconds?: number;
  sinceTime?: string;
  tailLines?: number;
  follow?: boolean;
  untilTime?: string;
  filter?: string;
  kind?: string;
  group?: string;
  resourceName?: string;
  previous?: boolean;
  appNamespace?: string;
  project?: string;
  matchCase?: boolean;
}

/** Message `application.LogEntry`. */
export interface LogEntry {
  content: string;
  /** deprecated in favor of timeStampStr since meta.v1.Time don't support nano time */
  timeStamp: string;
  last: boolean;
  timeStampStr: string;
  podName: string;
}

/** Message `application.ListAppLinksRequest`. */
export interface ListAppLinksRequest {
  name: string;
  namespace?: string;
  project?: string;
}

/** Message `application.LinksResponse`. */
export interface LinksResponse {
  items?: LinkInfo[];
}

/** ApplicationSetGetQuery is a query for applicationset resources */
export interface ApplicationSetGetQuery {
  /** the applicationsets's name */
  name?: string;
  /** The application set namespace. Default empty is argocd control plane namespace */
  appsetNamespace?: string;
}

/** ApplicationSetGetQuery is a query for applicationset resources */
export interface ApplicationSetGenerateRequest {
  /** the applicationsets */
  applicationSet?: ApplicationSet;
}

/** ApplicationSetGenerateResponse is a response for applicationset generate request */
export interface ApplicationSetGenerateResponse {
  applications?: Application[];
}

/** Message `applicationset.ApplicationSetListQuery`. */
export interface ApplicationSetListQuery {
  /** the project names to restrict returned list applicationsets */
  projects?: string[];
  /** the selector to restrict returned list to applications only with matched labels */
  selector?: string;
  /** The application set namespace. Default empty is argocd control plane namespace */
  appsetNamespace?: string;
}

/** Message `applicationset.ApplicationSetCreateRequest`. */
export interface ApplicationSetCreateRequest {
  applicationset?: ApplicationSet;
  upsert?: boolean;
  dryRun?: boolean;
}

/** Message `applicationset.ApplicationSetDeleteRequest`. */
export interface ApplicationSetDeleteRequest {
  name?: string;
  /** The application set namespace. Default empty is argocd control plane namespace */
  appsetNamespace?: string;
}

/** Message `applicationset.ApplicationSetResponse`. */
export interface ApplicationSetResponse {
  project?: string;
  applicationset?: ApplicationSet;
}

/** Message `applicationset.ApplicationSetTreeQuery`. */
export interface ApplicationSetTreeQuery {
  name?: string;
  /** The application set namespace. Default empty is argocd control plane namespace */
  appsetNamespace?: string;
}

/** Message `applicationset.ApplicationSetWatchQuery`. */
export interface ApplicationSetWatchQuery {
  name?: string;
  projects?: string[];
  selector?: string;
  appSetNamespace?: string;
  /** when specified with a watch call, shows changes that occur after that particular version of a resource. */
  resourceVersion?: string;
}

/** Message `notification.TriggersListRequest`. */
export type TriggersListRequest = Record<string, never>;

/** Message `notification.TriggerList`. */
export interface TriggerList {
  items?: Trigger[];
}

/** Message `notification.ServicesListRequest`. */
export type ServicesListRequest = Record<string, never>;

/** Message `notification.ServiceList`. */
export interface ServiceList {
  items?: Service[];
}

/** Message `notification.TemplatesListRequest`. */
export type TemplatesListRequest = Record<string, never>;

/** Message `notification.TemplateList`. */
export interface TemplateList {
  items?: Template[];
}

/** RepoQuery is a query for Repository resources */
export interface RepoQuery {
  /** Repo URL for query */
  repo?: string;
  /** Whether to force a cache refresh on repo's connection state */
  forceRefresh?: boolean;
  /** App project for query */
  appProject?: string;
}

/** RepoAppsQuery is a query for Repository apps */
export interface RepoAppsQuery {
  repo?: string;
  revision?: string;
  appName?: string;
  appProject?: string;
}

/** RepoAppsResponse contains applications of specified repository */
export interface RepoAppsResponse {
  items?: AppInfo[];
}

/** RepoAppDetailsQuery contains query information for app details request */
export interface RepoAppDetailsQuery {
  source?: ApplicationSource;
  appName?: string;
  appProject?: string;
  /** source index (for multi source apps) */
  sourceIndex?: number;
  /** versionId from historical data (for multi source apps) */
  versionId?: number;
}

/** RepoCreateRequest is a request for creating repository config */
export interface RepoCreateRequest {
  /** Repository definition */
  repo?: Repository;
  /** Whether to create in upsert mode */
  upsert?: boolean;
  /** Whether to operate on credential set instead of repository */
  credsOnly?: boolean;
}

/** Message `repository.RepoUpdateRequest`. */
export interface RepoUpdateRequest {
  repo?: Repository;
}

/** Message `repository.RepoResponse`. */
export type RepoResponse = Record<string, never>;

/** RepoAccessQuery is a query for checking access to a repo */
export interface RepoAccessQuery {
  /** The URL to the repo */
  repo?: string;
  /** Username for accessing repo */
  username?: string;
  /** Password for accessing repo */
  password?: string;
  /** Private key data for accessing SSH repository */
  sshPrivateKey?: string;
  /** Whether to skip certificate or host key validation */
  insecure?: boolean;
  /** TLS client cert data for accessing HTTPS repository */
  tlsClientCertData?: string;
  /** TLS client cert key for accessing HTTPS repository */
  tlsClientCertKey?: string;
  /** The type of the repo */
  type?: string;
  /** The name of the repo */
  name?: string;
  /** Whether helm-oci support should be enabled for this repo */
  enableOci?: boolean;
  /** Github App Private Key PEM data */
  githubAppPrivateKey?: string;
  /** Github App ID of the app used to access the repo */
  githubAppID?: number;
  /** Github App Installation ID of the installed GitHub App */
  githubAppInstallationID?: number;
  /** Github App Enterprise base url if empty will default to https://api.github.com */
  githubAppEnterpriseBaseUrl?: string;
  /** HTTP/HTTPS proxy to access the repository */
  proxy?: string;
  /** Reference between project and repository that allow you automatically to be added as item inside SourceRepos project entity */
  project?: string;
  /** Google Cloud Platform service account key */
  gcpServiceAccountKey?: string;
  /** Whether to force HTTP basic auth */
  forceHttpBasicAuth?: boolean;
  /** Whether to use azure workload identity for authentication */
  useAzureWorkloadIdentity?: boolean;
  /** BearerToken contains the bearer token used for Git auth at the repo server */
  bearerToken?: string;
  /** Whether https should be disabled for an OCI repo */
  insecureOciForceHttp?: boolean;
  /** Azure Service Principal Client ID */
  azureServicePrincipalClientId?: string;
  /** Azure Service Principal Client Secret */
  azureServicePrincipalClientSecret?: string;
  /** Azure Service Principal Tenant ID */
  azureServicePrincipalTenantId?: string;
  /** Azure Active Directory Endpoint */
  azureActiveDirectoryEndpoint?: string;
}

/** RepoCredsQuery is a query for RepoCreds resources */
export interface RepoCredsQuery {
  /** Repo URL for query */
  url?: string;
}

/** RepoCreateRequest is a request for creating repository credentials config */
export interface RepoCredsCreateRequest {
  /** Repository definition */
  creds?: RepoCreds;
  /** Whether to create in upsert mode */
  upsert?: boolean;
}

/** RepoCredsUpdateRequest is a request for updating existing repository credentials config */
export interface RepoCredsUpdateRequest {
  creds?: RepoCreds;
}

/** Message `repocreds.RepoCredsDeleteRequest`. */
export interface RepoCredsDeleteRequest {
  url?: string;
}

/** RepoCredsResponse is a response to most repository credentials requests */
export type RepoCredsResponse = Record<string, never>;

/** Get the current user's userInfo info */
export type GetUserInfoRequest = Record<string, never>;

/** The current user's userInfo info */
export interface GetUserInfoResponse {
  loggedIn?: boolean;
  username?: string;
  iss?: string;
  groups?: string[];
}

/** SessionCreateRequest is for logging in. */
export interface SessionCreateRequest {
  username?: string;
  password?: string;
  token?: string;
}

/** SessionResponse wraps the created token or returns an empty string if deleted. */
export interface SessionResponse {
  token?: string;
}

/** SessionDeleteRequest is for logging out. */
export type SessionDeleteRequest = Record<string, never>;

/** SettingsQuery is a query for Argo CD settings */
export type SettingsQuery = Record<string, never>;

/** Message `cluster.Settings`. */
export interface Settings {
  url?: string;
  dexConfig?: DexConfig;
  oidcConfig?: OIDCConfig;
  appLabelKey?: string;
  resourceOverrides?: Record<string, ResourceOverride>;
  statusBadgeEnabled?: boolean;
  googleAnalytics?: GoogleAnalyticsConfig;
  kustomizeOptions?: KustomizeOptions;
  /** Help settings */
  help?: Help;
  plugins?: Plugin[];
  userLoginsDisabled?: boolean;
  /** Deprecated: use sidecar plugins instead. */
  configManagementPlugins?: ConfigManagementPlugin[];
  kustomizeVersions?: string[];
  uiCssURL?: string;
  uiBannerContent?: string;
  uiBannerURL?: string;
  passwordPattern?: string;
  trackingMethod?: string;
  uiBannerPermanent?: boolean;
  uiBannerPosition?: string;
  statusBadgeRootUrl?: string;
  execEnabled?: boolean;
  controllerNamespace?: string;
  appsInAnyNamespaceEnabled?: boolean;
  impersonationEnabled?: boolean;
  installationID?: string;
  additionalUrls?: string[];
  hydratorEnabled?: boolean;
  syncWithReplaceAllowed?: boolean;
  uiLoginButtonText?: string;
  resourceViewEnabled?: boolean;
}

/** Message `cluster.SettingsPluginsResponse`. */
export interface SettingsPluginsResponse {
  plugins?: Plugin[];
}

/** ProjectTokenCreateRequest defines project token creation parameters. */
export interface ProjectTokenCreateRequest {
  project?: string;
  description?: string;
  role?: string;
  /** expiresIn represents a duration in seconds */
  expiresIn?: number;
  id?: string;
}

/** ProjectTokenResponse wraps the created token or returns an empty string if deleted. */
export interface ProjectTokenResponse {
  token?: string;
}

/** ProjectTokenCreateRequest defines project token deletion parameters. */
export interface ProjectTokenDeleteRequest {
  project?: string;
  role?: string;
  iat?: number;
  id?: string;
}

/** Message `project.EmptyResponse`. */
export type EmptyResponse = Record<string, never>;

/** ProjectCreateRequest defines project creation parameters. */
export interface ProjectCreateRequest {
  project?: AppProject;
  upsert?: boolean;
}

/** ProjectQuery is a query for Project resources */
export interface ProjectQuery {
  name?: string;
}

/** Message `project.DetailedProjectsResponse`. */
export interface DetailedProjectsResponse {
  globalProjects?: AppProject[];
  project?: AppProject;
  repositories?: Repository[];
  clusters?: Cluster[];
}

/** Message `project.GlobalProjectsResponse`. */
export interface GlobalProjectsResponse {
  items?: AppProject[];
}

/** Message `project.ProjectUpdateRequest`. */
export interface ProjectUpdateRequest {
  project?: AppProject;
}

/** Message `project.SyncWindowsQuery`. */
export interface SyncWindowsQuery {
  name?: string;
}

/** Message `project.SyncWindowsResponse`. */
export interface SyncWindowsResponse {
  windows?: InlineSyncWindow[];
}

/** Message `project.ListProjectLinksRequest`. */
export interface ListProjectLinksRequest {
  name?: string;
}

/** Message `account.CanIRequest`. */
export interface CanIRequest {
  resource?: string;
  action?: string;
  subresource?: string;
}

/** Message `account.CanIResponse`. */
export interface CanIResponse {
  value?: string;
}

/** Message `account.UpdatePasswordRequest`. */
export interface UpdatePasswordRequest {
  newPassword?: string;
  currentPassword?: string;
  name?: string;
}

/** Message `account.UpdatePasswordResponse`. */
export type UpdatePasswordResponse = Record<string, never>;

/** Message `account.ListAccountRequest`. */
export type ListAccountRequest = Record<string, never>;

/** Message `account.AccountsList`. */
export interface AccountsList {
  items?: Account[];
}

/** Message `account.GetAccountRequest`. */
export interface GetAccountRequest {
  name?: string;
}

/** Message `account.Account`. */
export interface Account {
  name?: string;
  enabled?: boolean;
  capabilities?: string[];
  tokens?: Token[];
}

/** Message `account.CreateTokenRequest`. */
export interface CreateTokenRequest {
  name?: string;
  /** expiresIn represents a duration in seconds */
  expiresIn?: number;
  id?: string;
}

/** Message `account.CreateTokenResponse`. */
export interface CreateTokenResponse {
  token?: string;
}

/** Message `account.DeleteTokenRequest`. */
export interface DeleteTokenRequest {
  name?: string;
  id?: string;
}

/** Message `account.EmptyResponse`. */
export type AccountEmptyResponse = Record<string, never>;

/** Message to query the server for configured repository certificates */
export interface RepositoryCertificateQuery {
  /** A file-glob pattern (not regular expression) the host name has to match */
  hostNamePattern?: string;
  /** The type of the certificate to match (ssh or https) */
  certType?: string;
  /** The sub type of the certificate to match (protocol dependent, usually only used for ssh certs) */
  certSubType?: string;
}

/** Request to create a set of certificates */
export interface RepositoryCertificateCreateRequest {
  /** List of certificates to be created */
  certificates?: RepositoryCertificateList;
  /** Whether to upsert already existing certificates */
  upsert?: boolean;
}

/** Message to query the server for configured GPG public keys */
export interface GnuPGPublicKeyQuery {
  /** The GPG key ID to query for */
  keyID?: string;
}

/** Request to create one or more public keys on the server */
export interface GnuPGPublicKeyCreateRequest {
  /** Raw key data of the GPG key(s) to create */
  publickey?: GnuPGPublicKey;
  /** Whether to upsert already existing public keys */
  upsert?: boolean;
}

/** Response to a public key creation request */
export interface GnuPGPublicKeyCreateResponse {
  /** List of GPG public keys that have been created */
  created?: GnuPGPublicKeyList;
  /** List of key IDs that haven been skipped because they already exist on the server */
  skipped?: string[];
}

/** Generic (empty) response for GPG public key CRUD requests */
export type GnuPGPublicKeyResponse = Record<string, never>;

/** CommitHydratedManifestsRequest is the request to commit hydrated manifests to a repository. */
export interface CommitHydratedManifestsRequest {
  /**
   * Repo contains repository information including, at minimum, the URL of the repository. Generally it will contain
   * repo credentials.
   */
  repo?: Repository;
  /** SyncBranch is the branch Argo CD syncs from, i.e. the hydrated branch. */
  syncBranch?: string;
  /** TargetBranch is the branch Argo CD is committing to, i.e. the branch that will be updated. */
  targetBranch?: string;
  /** DrySha is the commit SHA from the dry branch, i.e. pre-rendered manifest branch. */
  drySha?: string;
  /** CommitMessage is the commit message to use when committing changes. */
  commitMessage?: string;
  /** Paths contains the paths to write hydrated manifests to, along with the manifests and commands to execute. */
  paths?: PathDetails[];
  /** DryCommitMetadata contains metadata about the DRY commit, such as the author and committer. */
  dryCommitMetadata?: RevisionMetadata;
  /** AuthorName is the author name to use for the commit. If empty, defaults to "Argo CD". */
  authorName?: string;
  /** AuthorEmail is the author email to use for the commit. If empty, defaults to "argo-cd@example.com". */
  authorEmail?: string;
  /** ReadmeMessage is the message content for README template updates. */
  readmeMessage?: string;
}

/** ManifestsResponse is the response to the ManifestsRequest. */
export interface CommitHydratedManifestsResponse {
  /** HydratedSha is the commit SHA of the hydrated manifests commit. */
  hydratedSha?: string;
}

/**
 * AppStreamRequest is the request object used to send the application's
 * files over a stream.
 */
export interface AppStreamRequest {
  metadata?: ManifestRequestMetadata;
  file?: File;
}

/** Message `plugin.ManifestResponse`. */
export interface CmpManifestResponse {
  manifests?: string[];
  sourceType?: string;
}

/** CheckPluginConfigurationResponse contains a list of plugin configuration flags. */
export interface CheckPluginConfigurationResponse {
  isDiscoveryConfigured?: boolean;
  provideGitCreds?: boolean;
}

/** Message `plugin.RepositoryResponse`. */
export interface RepositoryResponse {
  isSupported?: boolean;
  isDiscoveryEnabled?: boolean;
}

/**
 * ParametersAnnouncementResponse contains a list of announcements. This list represents all the parameters which a CMP
 * is able to accept.
 */
export interface ParametersAnnouncementResponse {
  parameterAnnouncements?: ParameterAnnouncement[];
}

/** ClusterID holds a cluster server URL or cluster name */
export interface ClusterID {
  /** type is the type of the specified cluster identifier ( "server" - default, "name" ) */
  type?: string;
  /** value holds the cluster server URL or cluster name */
  value?: string;
}

/**
 * Event mirrors corev1.Event and exposes the fields consumed by the Argo CD
 * API and UI. Event is a report of an event somewhere in the cluster. Events
 * have a limited retention time and triggers and messages may evolve with
 * time. Event consumers should not rely on the timing of an event with a
 * given Reason reflecting a consistent underlying trigger, or the continued
 * existence of events with that Reason. Events should be treated as
 * informative, best-effort, supplemental data.
 */
export interface Event {
  /** Standard object's metadata. */
  metadata: ObjectMeta;
  /** The object that this event is about. */
  involvedObject: ObjectReference;
  /**
   * This should be a short, machine understandable string that gives the
   * reason for the transition into the object's current status.
   */
  reason?: string;
  /** A human-readable description of the status of this operation. */
  message?: string;
  /**
   * The component reporting this event. Should be a short machine
   * understandable string.
   */
  source: EventSource;
  /**
   * The time at which the event was first recorded. (Time of server receipt
   * is in TypeMeta.)
   */
  firstTimestamp: string;
  /** The time at which the most recent occurrence of this event was recorded. */
  lastTimestamp: string;
  /** The number of times this event has occurred. */
  count?: number;
  /**
   * Type of this event (Normal, Warning), new types could be added in the
   * future.
   */
  type?: string;
  /** Time when this Event was first observed. */
  eventTime: string;
  /**
   * Data about the Event series this event represents or nil if it's a
   * singleton Event.
   */
  series?: EventSeries;
  /** What action was taken/failed regarding to the Regarding object. */
  action?: string;
  /** Optional secondary object for more complex actions. */
  related?: ObjectReference;
  /**
   * Name of the controller that emitted this Event, e.g.
   * `kubernetes.io/kubelet`.
   */
  reportingComponent?: string;
  /** ID of the controller instance, e.g. `kubelet-xyzf`. */
  reportingInstance?: string;
}

/** Message `application.ApplicationSyncWindow`. */
export interface ApplicationSyncWindow {
  kind: string;
  schedule: string;
  duration: string;
  manualSync: boolean;
}

/** Message `application.ApplicationManifestQueryWithFiles`. */
export interface ApplicationManifestQueryWithFiles {
  name: string;
  checksum: string;
  appNamespace?: string;
  project?: string;
}

/** Message `application.FileChunk`. */
export interface FileChunk {
  chunk: Uint8Array;
}

/** Message `application.SyncOptions`. */
export interface SyncOptions {
  items?: string[];
}

/** Message `application.ResourceActionParameters`. */
export interface ResourceActionParameters {
  name: string;
  value: string;
}

/** Message `application.LinkInfo`. */
export interface LinkInfo {
  title: string;
  url: string;
  description?: string;
  iconClass?: string;
}

/** Message `notification.Trigger`. */
export interface Trigger {
  name: string;
}

/** Message `notification.Service`. */
export interface Service {
  name: string;
}

/** Message `notification.Template`. */
export interface Template {
  name: string;
}

/** AppInfo contains application type and app file path */
export interface AppInfo {
  type?: string;
  path?: string;
}

/** Message `cluster.DexConfig`. */
export interface DexConfig {
  connectors?: Connector[];
  /** dexAuthConnectorID is the connector ID that the login screen should redirect to directly, bypassing the connector selection screen */
  dexAuthConnectorID?: string;
}

/** Message `cluster.OIDCConfig`. */
export interface OIDCConfig {
  name?: string;
  issuer?: string;
  clientID?: string;
  cliClientID?: string;
  scopes?: string[];
  idTokenClaims?: Record<string, Claim>;
  enablePKCEAuthentication?: boolean;
}

/**
 * Customises how a kind of resource is compared and how its health is assessed.
 *
 * These are the field names of the JSON format; the lists of ignored fields are YAML texts there.
 */
export interface ResourceOverride {
  'health.lua'?: string;
  'health.lua.useOpenLibs'?: boolean;
  actions?: string;
  ignoreDifferences?: string;
  ignoreResourceUpdates?: string;
  knownTypeFields?: KnownTypeField[];
}

/** Message `cluster.GoogleAnalyticsConfig`. */
export interface GoogleAnalyticsConfig {
  trackingID?: string;
  anonymizeUsers?: boolean;
}

/** Help settings */
export interface Help {
  /** the URL for getting chat help, this will typically be your Slack channel for support */
  chatUrl?: string;
  /** the text for getting chat help, defaults to "Chat now!" */
  chatText?: string;
  /** the URLs for downloading argocd binaries */
  binaryUrls?: Record<string, string>;
}

/** Plugin settings */
export interface Plugin {
  /** the name of the plugin, e.g. "kasane" */
  name?: string;
}

/** Message `account.Token`. */
export interface Token {
  id?: string;
  issuedAt?: number;
  expiresAt?: number;
}

/**
 * PathDetails holds information about hydrated manifests to be written to a particular path in the hydrated manifests
 * commit.
 */
export interface PathDetails {
  /** Path is the path to write the hydrated manifests to. */
  path?: string;
  /** Manifests contains the manifests to write to the path. */
  manifests?: HydratedManifestDetails[];
  /** Commands contains the commands executed when hydrating the manifests. */
  commands?: string[];
}

/**
 * ManifestRequestMetadata defines the metada related to the file being sent
 * to the CMP server.
 */
export interface ManifestRequestMetadata {
  /** appName refers to the ArgoCD Application name */
  appName?: string;
  /** appRelPath points to the application relative path inside the tarball */
  appRelPath?: string;
  /** checksum is used to verify the integrity of the file */
  checksum?: string;
  /** size relates to the file size in bytes */
  size?: number;
  /** env is a list with the environment variables needed to generate manifests */
  env?: CmpEnvEntry[];
}

/** Message `plugin.File`. */
export interface File {
  chunk?: Uint8Array;
}

/**
 * ObjectReference contains enough information to let you inspect or modify
 * the referred object.
 */
export interface ObjectReference {
  /** Kind of the referent. */
  kind?: string;
  /** Namespace of the referent. */
  namespace?: string;
  /** Name of the referent. */
  name?: string;
  /** UID of the referent. */
  uid?: string;
  /** API version of the referent. */
  apiVersion?: string;
  /** Specific resourceVersion to which this reference is made, if any. */
  resourceVersion?: string;
  /**
   * If referring to a piece of an object instead of an entire object, this
   * string should contain a valid JSON/Go field access statement, such as
   * desiredState.manifest.containers[2]. For example, if the object reference
   * is to a container within a pod, this would take on a value like:
   * "spec.containers{name}" (where "name" refers to the name of the container
   * that triggered the event) or if no container name is specified
   * "spec.containers[2]" (container with index 2 in this pod).
   */
  fieldPath?: string;
}

/** EventSource contains information for an event. */
export interface EventSource {
  /** Component from which the event is generated. */
  component?: string;
  /** Node name on which the event is generated. */
  host?: string;
}

/**
 * EventSeries contain information on series of events, i.e. thing that was/is
 * happening continuously for some time.
 */
export interface EventSeries {
  /** Number of occurrences in this series up to the last heartbeat time. */
  count?: number;
  /** Time of the last occurrence observed. */
  lastObservedTime: string;
}

/** Message `cluster.Connector`. */
export interface Connector {
  name?: string;
  type?: string;
  id?: string;
}

/** Message `github.com.argoproj.argo_cd.server.settings.oidc.Claim`. */
export interface Claim {
  essential?: boolean;
  value?: string;
  values?: string[];
}

/** ManifestDetails contains the hydrated manifests. */
export interface HydratedManifestDetails {
  /** ManifestJSON is the hydrated manifest as JSON. */
  manifestJSON?: string;
}

/** EnvEntry represents an entry in the application's environment */
export interface CmpEnvEntry {
  /** Name is the name of the variable, usually expressed in uppercase */
  name?: string;
  /** Value is the value of the variable */
  value?: string;
}
