/**
 * Types of the Argo CD API objects: Application, AppProject, ApplicationSet and what the API returns.
 *
 * Generated from `pkg/apis/application/v1alpha1` in Argo CD v3.6.7 by scripts/api-types-generator.go.txt; do not edit.
 */
import type { JsonObject } from '../json/index.ts';
import type { ObjectMeta } from '../kube/types.ts';

export type { ObjectMeta };

/** Metadata of a list. */
export interface ListMeta {
  resourceVersion?: string;
  continue?: string;
  remainingItemCount?: number;
}

/** Selects objects by their labels. */
export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: LabelSelectorRequirement[];
}

/** One condition of a label selector. */
export interface LabelSelectorRequirement {
  key: string;
  operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist';
  values?: string[];
}

/** Refers to one key of a Secret. */
export interface SecretKeySelector {
  name?: string;
  key: string;
  optional?: boolean;
}

export interface GroupKind {
  group: string;
  kind: string;
}

/** Where a load balancer can be reached. */
export interface LoadBalancerIngress {
  ip?: string;
  hostname?: string;
  ipMode?: string;
  ports?: JsonObject[];
}

/** Versions and identifiers of a node. */
export type NodeSystemInfo = Record<string, string>;

/** Health of a resource or application. */
export type HealthStatusCode = 'Unknown' | 'Progressing' | 'Healthy' | 'Suspended' | 'Degraded' | 'Missing';

/** State of a sync operation. */
export type OperationPhase = 'Running' | 'Terminating' | 'Failed' | 'Error' | 'Succeeded';

/** What a sync did with a resource. */
export type ResultCode = 'Synced' | 'SyncFailed' | 'Pruned' | 'PruneSkipped';

/** Part of a sync in which a resource is applied. */
export type SyncPhase = 'PreSync' | 'Sync' | 'PostSync' | 'SyncFail' | 'PreDelete' | 'PostDelete';

/** When a hook runs; `Skip` leaves the manifest out of the sync. */
export type HookType = SyncPhase | 'Skip';

/** Application is a definition of Application resource. */
export interface Application {
  apiVersion?: string;
  kind?: string;
  /** Common: shared with ApplicationSet */
  metadata: ObjectMeta;
  /** Common: shared with ApplicationSet (different type) */
  spec: ApplicationSpec;
  /** Common: shared with ApplicationSet (different type) */
  status?: ApplicationStatus;
  /** Application-only: not in ApplicationSet */
  operation?: Operation;
}

/** ApplicationList is list of Application resources */
export interface ApplicationList {
  apiVersion?: string;
  kind?: string;
  metadata: ListMeta;
  items: Application[] | null;
}

/** ApplicationWatchEvent contains information about application change. */
export interface ApplicationWatchEvent {
  type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK' | 'ERROR';
  /**
   * Application is:
   *  * If Type is Added or Modified: the new state of the object.
   *  * If Type is Deleted: the state of the object immediately before deletion.
   *  * If Type is Error: *api.Status is recommended; other types may make sense
   *    depending on context.
   */
  application: Application;
}

/**
 * AppProject provides a logical grouping of applications, providing controls for:
 * * where the apps may deploy to (cluster whitelist)
 * * what may be deployed (repository whitelist, resource whitelist/blacklist)
 * * who can access these applications (roles, OIDC group claims bindings)
 * * and what they can do (RBAC policies)
 * * automation access to these roles (JWT tokens)
 */
export interface AppProject {
  apiVersion?: string;
  kind?: string;
  metadata: ObjectMeta;
  spec: AppProjectSpec;
  status?: AppProjectStatus;
}

/** AppProjectList is list of AppProject resources */
export interface AppProjectList {
  apiVersion?: string;
  kind?: string;
  metadata: ListMeta;
  items: AppProject[] | null;
}

/** ApplicationSet is a set of Application resources. */
export interface ApplicationSet {
  apiVersion?: string;
  kind?: string;
  /** Common: shared with Application */
  metadata: ObjectMeta;
  /** Common: shared with Application (different type) */
  spec: ApplicationSetSpec;
  /** Common: shared with Application (different type) */
  status?: ApplicationSetStatus;
}

/** ApplicationSetList contains a list of ApplicationSet */
export interface ApplicationSetList {
  apiVersion?: string;
  kind?: string;
  metadata?: ListMeta;
  items: ApplicationSet[] | null;
}

/** ApplicationSetWatchEvent contains information about application change. */
export interface ApplicationSetWatchEvent {
  /**
   * Type represents the Kubernetes watch event type. The protobuf tag uses
   * casttype to ensure the generated Go code keeps this field as
   * watch.EventType (a strong Go type) instead of falling back to a plain string
   */
  type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK' | 'ERROR';
  /**
   * ApplicationSet is:
   *  * If Type is Added or Modified: the new state of the object.
   *  * If Type is Deleted: the state of the object immediately before deletion.
   *  * If Type is Error: *api.Status is recommended; other types may make sense
   *    depending on context
   */
  applicationSet: ApplicationSet;
}

/** Cluster is the definition of a cluster resource */
export interface Cluster {
  /** Server is the API server URL of the Kubernetes cluster */
  server: string;
  /** Name of the cluster. If omitted, will use the server address */
  name: string;
  /** Config holds cluster information for connecting to a cluster */
  config: ClusterConfig;
  /**
   * Deprecated: use Info.ConnectionState field instead.
   * ConnectionState contains information about cluster connection state
   */
  connectionState?: ConnectionState;
  /**
   * Deprecated: use Info.ServerVersion field instead.
   * The server version
   */
  serverVersion?: string;
  /** Holds list of namespaces which are accessible in that cluster. Cluster level resources will be ignored if namespace list is not empty. */
  namespaces?: string[];
  /** RefreshRequestedAt holds time when cluster cache refresh has been requested */
  refreshRequestedAt?: string;
  /** Info holds information about cluster cache and state */
  info?: ClusterInfo;
  /** Shard contains optional shard number. Calculated on the fly by the application controller if not specified. */
  shard?: number;
  /** Indicates if cluster level resources should be managed. This setting is used only if cluster is connected in a namespaced mode. */
  clusterResources?: boolean;
  /** Reference between project and cluster that allow you automatically to be added as item inside Destinations project entity */
  project?: string;
  /** Labels for cluster secret metadata */
  labels?: Record<string, string>;
  /** Annotations for cluster secret metadata */
  annotations?: Record<string, string>;
  /** ConfigHash is an opaque value which tracks changes to the desired configuration of a Cluster */
  configHash?: number;
}

/** ClusterList is a collection of Clusters. */
export interface ClusterList {
  metadata?: ListMeta;
  items: Cluster[] | null;
}

/** Repository is a repository holding application configurations */
export interface Repository {
  /** Repo contains the URL to the remote repository */
  repo: string;
  /** Username contains the user name used for authenticating at the remote repository */
  username?: string;
  /** Password contains the password or PAT used for authenticating at the remote repository */
  password?: string;
  /** SSHPrivateKey contains the PEM data for authenticating at the repo server. Only used with Git repos. */
  sshPrivateKey?: string;
  /** ConnectionState contains information about the current state of connection to the repository server */
  connectionState?: ConnectionState;
  /**
   * InsecureIgnoreHostKey should not be used anymore, Insecure is favoured
   * Used only for Git repos
   */
  insecureIgnoreHostKey?: boolean;
  /** Insecure specifies whether the connection to the repository ignores any errors when verifying TLS certificates or SSH host keys */
  insecure?: boolean;
  /** EnableLFS specifies whether git-lfs support should be enabled for this repo. Only valid for Git repositories. */
  enableLfs?: boolean;
  /** TLSClientCertData contains a certificate in PEM format for authenticating at the repo server */
  tlsClientCertData?: string;
  /** TLSClientCertKey contains a private key in PEM format for authenticating at the repo server */
  tlsClientCertKey?: string;
  /** Type specifies the type of the repo. Can be either "git" or "helm. "git" is assumed if empty or absent. */
  type?: string;
  /** Name specifies a name to be used for this repo. Only used with Helm repos */
  name?: string;
  /** Whether credentials were inherited from a credential set */
  inheritedCreds?: boolean;
  /** EnableOCI specifies whether helm-oci support should be enabled for this repo */
  enableOCI?: boolean;
  /** Github App Private Key PEM data */
  githubAppPrivateKey?: string;
  /** GithubAppId specifies the ID of the GitHub app used to access the repo */
  githubAppID?: number;
  /** GithubAppInstallationId specifies the installation ID of the GitHub App used to access the repo */
  githubAppInstallationID?: number;
  /** GithubAppEnterpriseBaseURL specifies the base URL of GitHub Enterprise installation. If empty will default to https://api.github.com */
  githubAppEnterpriseBaseUrl?: string;
  /** Proxy specifies the HTTP/HTTPS proxy used to access the repo */
  proxy?: string;
  /** Reference between project and repository that allows it to be automatically added as an item inside SourceRepos project entity */
  project?: string;
  /** GCPServiceAccountKey specifies the service account key in JSON format to be used for getting credentials to Google Cloud Source repos */
  gcpServiceAccountKey?: string;
  /** ForceHttpBasicAuth specifies whether Argo CD should attempt to force basic auth for HTTP connections */
  forceHttpBasicAuth?: boolean;
  /** NoProxy specifies a list of targets where the proxy isn't used, applies only in cases where the proxy is applied */
  noProxy?: string;
  /** UseAzureWorkloadIdentity specifies whether to use Azure Workload Identity for authentication */
  useAzureWorkloadIdentity?: boolean;
  /** BearerToken contains the bearer token used for Git BitBucket Data Center auth at the repo server */
  bearerToken?: string;
  /** InsecureOCIForceHttp specifies whether the connection to the repository uses TLS at _all_. If true, no TLS. This flag is applicable for OCI repos only. */
  insecureOCIForceHttp?: boolean;
  /** Depth specifies the depth for shallow clones. A value of 0 or omitting the field indicates a full clone. */
  depth?: number;
  /**
   * WebhookManifestCacheWarmDisabled disables manifest cache warming during webhook processing for this repository.
   * When set, webhook handlers will only trigger reconciliation for affected applications and skip Redis cache
   * operations for unaffected ones. Recommended for large monorepos with plain YAML manifests.
   */
  webhookManifestCacheWarmDisabled?: boolean;
  /** AzureServicePrincipalClientId specifies the client ID of the Azure Service Principal used to access the repo */
  azureServicePrincipalClientId?: string;
  /** AzureServicePrincipalClientSecret specifies the client secret of the Azure Service Principal used to access the repo */
  azureServicePrincipalClientSecret?: string;
  /** AzureServicePrincipalTenantId specifies the tenant ID of the Azure Service Principal used to access the repo */
  azureServicePrincipalTenantId?: string;
  /** AzureActiveDirectoryEndpoint specifies the Azure Active Directory endpoint used for Service Principal authentication. If empty will default to https://login.microsoftonline.com */
  azureActiveDirectoryEndpoint?: string;
}

/** RepositoryList is a collection of Repositories. */
export interface RepositoryList {
  metadata?: ListMeta;
  items: Repositories;
}

/** RepoCreds holds the definition for repository credentials */
export interface RepoCreds {
  /** URL is the URL to which these credentials match */
  url: string;
  /** Username for authenticating at the repo server */
  username?: string;
  /** Password for authenticating at the repo server */
  password?: string;
  /** SSHPrivateKey contains the private key data for authenticating at the repo server using SSH (only Git repos) */
  sshPrivateKey?: string;
  /** TLSClientCertData specifies the TLS client cert data for authenticating at the repo server */
  tlsClientCertData?: string;
  /** TLSClientCertKey specifies the TLS client cert key for authenticating at the repo server */
  tlsClientCertKey?: string;
  /** GithubAppPrivateKey specifies the private key PEM data for authentication via GitHub app */
  githubAppPrivateKey?: string;
  /** GithubAppId specifies the Github App ID of the app used to access the repo for GitHub app authentication */
  githubAppID?: number;
  /** GithubAppInstallationId specifies the ID of the installed GitHub App for GitHub app authentication */
  githubAppInstallationID?: number;
  /** GithubAppEnterpriseBaseURL specifies the GitHub API URL for GitHub app authentication. If empty will default to https://api.github.com */
  githubAppEnterpriseBaseUrl?: string;
  /** EnableOCI specifies whether helm-oci support should be enabled for this repo */
  enableOCI?: boolean;
  /** Type specifies the type of the repoCreds. Can be either "git", "helm" or "oci". "git" is assumed if empty or absent. */
  type?: string;
  /** GCPServiceAccountKey specifies the service account key in JSON format to be used for getting credentials to Google Cloud Source repos */
  gcpServiceAccountKey?: string;
  /** Proxy specifies the HTTP/HTTPS proxy used to access repos at the repo server */
  proxy?: string;
  /** ForceHttpBasicAuth specifies whether Argo CD should attempt to force basic auth for HTTP connections */
  forceHttpBasicAuth?: boolean;
  /** NoProxy specifies a list of targets where the proxy isn't used, applies only in cases where the proxy is applied */
  noProxy?: string;
  /** UseAzureWorkloadIdentity specifies whether to use Azure Workload Identity for authentication */
  useAzureWorkloadIdentity?: boolean;
  /** BearerToken contains the bearer token used for Git BitBucket Data Center auth at the repo server */
  bearerToken?: string;
  /** InsecureOCIForceHttp specifies whether the connection to the repository uses TLS at _all_. If true, no TLS. This flag is applicable for OCI repos only. */
  insecureOCIForceHttp?: boolean;
  /** AzureServicePrincipalClientId specifies the client ID of the Azure Service Principal used to access the repo */
  azureServicePrincipalClientId?: string;
  /** AzureServicePrincipalClientSecret specifies the client secret of the Azure Service Principal used to access the repo */
  azureServicePrincipalClientSecret?: string;
  /** AzureServicePrincipalTenantId specifies the tenant ID of the Azure Service Principal used to access the repo */
  azureServicePrincipalTenantId?: string;
  /** AzureActiveDirectoryEndpoint specifies the Azure Active Directory endpoint used for Service Principal authentication. If empty will default to https://login.microsoftonline.com */
  azureActiveDirectoryEndpoint?: string;
}

/** RepositoryList is a collection of Repositories. */
export interface RepoCredsList {
  metadata?: ListMeta;
  items: RepoCreds[] | null;
}

/** A RepositoryCertificate is either SSH known hosts entry or TLS certificate */
export interface RepositoryCertificate {
  /** ServerName specifies the DNS name of the server this certificate is intended for */
  serverName: string;
  /** CertType specifies the type of the certificate - currently one of "https" or "ssh" */
  certType: string;
  /** CertSubType specifies the sub type of the cert, i.e. "ssh-rsa" */
  certSubType: string;
  /** CertData contains the actual certificate data, dependent on the certificate type */
  certData: string | null;
  /** CertInfo will hold additional certificate info, depdendent on the certificate type (e.g. SSH fingerprint, X509 CommonName) */
  certInfo: string;
}

/** RepositoryCertificateList is a collection of RepositoryCertificates */
export interface RepositoryCertificateList {
  metadata?: ListMeta;
  /** List of certificates to be processed */
  items: RepositoryCertificate[] | null;
}

/** GnuPGPublicKey is a representation of a GnuPG public key */
export interface GnuPGPublicKey {
  /** KeyID specifies the key ID, in hexadecimal string format */
  keyID: string;
  /** Fingerprint is the fingerprint of the key */
  fingerprint?: string;
  /** Owner holds the owner identification, e.g. a name and e-mail address */
  owner?: string;
  /** Trust holds the level of trust assigned to this key */
  trust?: string;
  /** SubType holds the key's subtype (e.g. rsa4096) */
  subType?: string;
  /** KeyData holds the raw key data, in base64 encoded format */
  keyData?: string;
}

/** GnuPGPublicKeyList is a collection of GnuPGPublicKey objects */
export interface GnuPGPublicKeyList {
  metadata?: ListMeta;
  items: GnuPGPublicKey[] | null;
}

/** ApplicationTree represents the hierarchical structure of resources associated with an Argo CD application. */
export interface ApplicationTree {
  /**
   * Nodes contains a list of resources that are either directly managed by the application
   * or are children of directly managed resources.
   */
  nodes?: ResourceNode[];
  /**
   * OrphanedNodes contains resources that exist in the same namespace as the application
   * but are not managed by it. This list is populated only if orphaned resource tracking
   * is enabled in the application's project settings.
   */
  orphanedNodes?: ResourceNode[];
  /** Hosts provides a list of Kubernetes nodes that are running pods related to the application. */
  hosts?: HostInfo[];
  /**
   * ShardsCount represents the total number of shards the application tree is split into.
   * This is used to distribute resource processing across multiple shards.
   */
  shardsCount?: number;
}

/**
 * ResourceDiff holds the diff between a live and target resource object in Argo CD.
 * It is used to compare the desired state (from Git/Helm) with the actual state in the cluster.
 */
export interface ResourceDiff {
  /** Group represents the API group of the resource (e.g., "apps" for Deployments). */
  group?: string;
  /** Kind represents the Kubernetes resource kind (e.g., "Deployment", "Service"). */
  kind?: string;
  /** Namespace specifies the namespace where the resource exists. */
  namespace?: string;
  /** Name is the name of the resource. */
  name?: string;
  /** TargetState contains the JSON-serialized resource manifest as defined in the Git/Helm repository. */
  targetState?: string;
  /** LiveState contains the JSON-serialized resource manifest of the resource currently running in the cluster. */
  liveState?: string;
  /**
   * Diff contains the JSON patch representing the difference between the live and target resource.
   *
   * Deprecated: Use NormalizedLiveState and PredictedLiveState instead to compute differences.
   */
  diff?: string;
  /** Hook indicates whether this resource is a hook resource (e.g., pre-sync or post-sync hooks). */
  hook?: boolean;
  /**
   * NormalizedLiveState contains the JSON-serialized live resource state after applying normalizations.
   * Normalizations may include ignoring irrelevant fields like timestamps or defaults applied by Kubernetes.
   */
  normalizedLiveState?: string;
  /**
   * PredictedLiveState contains the JSON-serialized resource state that Argo CD predicts based on the
   * combination of the normalized live state and the desired target state.
   */
  predictedLiveState?: string;
  /** ResourceVersion is the Kubernetes resource version, which helps in tracking changes. */
  resourceVersion?: string;
  /** Modified indicates whether the live resource has changes compared to the target resource. */
  modified?: boolean;
}

/**
 * RevisionMetadata contains metadata for a specific revision in a Git repository. This field is used by the
 * Source Hydrator feature which may be removed in the future.
 */
export interface RevisionMetadata {
  /**
   * who authored this revision,
   * typically their name and email, e.g. "John Doe <john_doe@my-company.com>",
   * but might not match this example
   */
  author?: string;
  /** Date specifies when the revision was authored */
  date: string | null;
  /**
   * Tags specifies any tags currently attached to the revision
   * Floating tags can move from one revision to another
   */
  tags?: string[];
  /** Message contains the message associated with the revision, most likely the commit message. */
  message?: string;
  /**
   * SignatureInfo contains a hint on the signer if the revision was signed with GPG, and signature verification is enabled.
   *
   * Deprecated: Use SourceIntegrityResult for more detailed information. SignatureInfo will be removed with the next major version.
   */
  signatureInfo?: string;
  /** References contains references to information that's related to this commit in some way. */
  references?: RevisionReference[];
  sourceIntegrityResult?: SourceIntegrityCheckResult;
}

/** ChartDetails contains helm chart metadata for a specific version */
export interface ChartDetails {
  description?: string;
  /** The URL of this projects home page, e.g. "http://example.com" */
  home?: string;
  /** List of maintainer details, name and email, e.g. ["John Doe <john_doe@my-company.com>"] */
  maintainers?: string[];
}

/** OCIMetadata contains metadata for a specific revision in an OCI repository */
export interface OCIMetadata {
  createdAt?: string;
  authors?: string;
  imageUrl?: string;
  docsUrl?: string;
  sourceUrl?: string;
  version?: string;
  description?: string;
}

/** HostInfo holds metadata and resource usage metrics for a specific host in the cluster. */
export interface HostInfo {
  /** Name is the hostname or node name in the Kubernetes cluster. */
  name?: string;
  /** ResourcesInfo provides a list of resource usage details for different resource types on this host. */
  resourcesInfo?: HostResourceInfo[];
  /** SystemInfo contains detailed system-level information about the host, such as OS, kernel version, and architecture. */
  systemInfo?: NodeSystemInfo;
  /** Labels holds the labels attached to the host. */
  labels?: Record<string, string>;
}

/**
 * ResourceAction represents an individual action that can be performed on a resource.
 * It includes parameters, an optional disabled flag, an icon for display, and a name for the action.
 */
export interface ResourceAction {
  /** Name is the name or identifier for the action. */
  name?: string;
  /** Params contains the parameters required to execute the action. */
  params?: ResourceActionParam[];
  /** Disabled indicates whether the action is disabled. */
  disabled?: boolean;
  /** IconClass specifies the CSS class for the action's icon. */
  iconClass?: string;
  /** DisplayName provides a user-friendly name for the action. */
  displayName?: string;
}

/** ResourceOverride holds configuration to customize resource diffing and health assessment */
export interface ResourceOverride {
  /** HealthLua contains a Lua script that defines custom health checks for the resource. */
  HealthLua: string;
  /** UseOpenLibs indicates whether to use open-source libraries for the resource. */
  UseOpenLibs: boolean;
  /** Actions defines the set of actions that can be performed on the resource, as a Lua script. */
  Actions: string;
  /** IgnoreDifferences contains configuration for which differences should be ignored during the resource diffing. */
  IgnoreDifferences: OverrideIgnoreDiff;
  /** IgnoreResourceUpdates holds configuration for ignoring updates to specific resource fields. */
  IgnoreResourceUpdates: OverrideIgnoreDiff;
  /** KnownTypeFields lists fields for which unit conversions should be applied. */
  KnownTypeFields: KnownTypeField[] | null;
}

/** KustomizeOptions are options for kustomize to use when building manifests */
export interface KustomizeOptions {
  /** BuildOptions is a string of build parameters to use when calling `kustomize build` */
  BuildOptions: string;
  /**
   * BinaryPath holds optional path to kustomize binary
   *
   * Deprecated: Use settings.Settings instead. See: settings.Settings.KustomizeVersions.
   * If this field is set, it will be used as the Kustomize binary path.
   * Otherwise, Versions is used.
   */
  BinaryPath: string;
  /** Versions is a list of Kustomize versions and their corresponding binary paths and build options. */
  Versions: KustomizeVersion[] | null;
}

/** HelmOptions holds helm options */
export interface HelmOptions {
  ValuesFileSchemes: string[] | null;
}

export interface RefTarget {
  Repo: Repository;
  TargetRevision: string;
  Chart: string;
}

/** ConfigManagementPlugin contains config management plugin configuration */
export interface ConfigManagementPlugin {
  name: string;
  init?: Command;
  generate: Command;
  lockRepo?: boolean;
}

/**
 * OverrideIgnoreDiff contains configurations about how fields should be ignored during diffs between
 * the desired state and live state
 */
export interface OverrideIgnoreDiff {
  /** JSONPointers is a JSON path list following the format defined in RFC4627 (https://datatracker.ietf.org/doc/html/rfc6902#section-3) */
  jsonPointers: string[] | null;
  /** JQPathExpressions is a JQ path list that will be evaludated during the diff process */
  jqPathExpressions: string[] | null;
  /**
   * ManagedFieldsManagers is a list of trusted managers. Fields mutated by those managers will take precedence over the
   * desired state defined in the SCM and won't be displayed in diffs
   */
  managedFieldsManagers: string[] | null;
}

/**
 * KnownTypeField contains a mapping between a Custom Resource Definition (CRD) field
 * and a well-known Kubernetes type. This mapping is primarily used for unit conversions
 * in resources where the type is not explicitly defined (e.g., converting "0.1" to "100m" for CPU requests).
 */
export interface KnownTypeField {
  /**
   * Field represents the JSON path to the specific field in the CRD that requires type conversion.
   * Example: "spec.resources.requests.cpu"
   */
  field?: string;
  /**
   * Type specifies the expected Kubernetes type for the field, such as "cpu" or "memory".
   * This helps in converting values between different formats (e.g., "0.1" to "100m" for CPU).
   */
  type?: string;
}

/**
 * ApplicationSetTree holds nodes which belongs to the application
 * Used to build a tree of an ApplicationSet and its children
 */
export interface ApplicationSetTree {
  /** Nodes contains list of nodes which are directly managed by the applicationset */
  nodes?: ResourceNode[];
}

/** ApplicationSpec represents desired application state. Contains link to repository with application definition and additional parameters link definition revision. */
export interface ApplicationSpec {
  /** Source is a reference to the location of the application's manifests or chart */
  source?: ApplicationSource;
  /** Destination is a reference to the target Kubernetes server and namespace */
  destination: ApplicationDestination;
  /**
   * Project is a reference to the project this application belongs to.
   * The empty string means that application belongs to the 'default' project.
   */
  project: string;
  /** SyncPolicy controls when and how a sync will be performed */
  syncPolicy?: SyncPolicy;
  /** IgnoreDifferences is a list of resources and their fields which should be ignored during comparison */
  ignoreDifferences?: IgnoreDifferences;
  /** Info contains a list of information (URLs, email addresses, and plain text) that relates to the application */
  info?: Info[];
  /**
   * RevisionHistoryLimit limits the number of items kept in the application's revision history, which is used for informational purposes as well as for rollbacks to previous versions.
   * This should only be changed in exceptional circumstances.
   * Setting to zero will store no history. This will reduce storage used.
   * Increasing will increase the space used to store the history, so we do not recommend increasing it.
   * Default is 10.
   */
  revisionHistoryLimit?: number;
  /** Sources is a reference to the location of the application's manifests or chart */
  sources?: ApplicationSources;
  /** SourceHydrator provides a way to push hydrated manifests back to git before syncing them to the cluster. */
  sourceHydrator?: SourceHydrator;
}

/** ApplicationStatus contains status information for the application */
export interface ApplicationStatus {
  /** Resources is a list of Kubernetes resources managed by this application */
  resources?: ResourceStatus[];
  /** Sync contains information about the application's current sync status */
  sync?: SyncStatus;
  /** Health contains information about the application's current health status */
  health?: AppHealthStatus;
  /** History contains information about the application's sync history */
  history?: RevisionHistories;
  /** Conditions is a list of currently observed application conditions */
  conditions?: ApplicationCondition[];
  /** ReconciledAt indicates when the application state was reconciled using the latest git version */
  reconciledAt?: string;
  /** OperationState contains information about any ongoing operations, such as a sync */
  operationState?: OperationState;
  /**
   * ObservedAt indicates when the application state was updated without querying latest git state
   *
   * Deprecated: controller no longer updates ObservedAt field
   */
  observedAt?: string;
  /** SourceType specifies the type of this application */
  sourceType?: ApplicationSourceType;
  /** Summary contains a list of URLs and container images used by this application */
  summary?: ApplicationSummary;
  /** ResourceHealthSource indicates where the resource health status is stored: inline if not set or appTree */
  resourceHealthSource?: ResourceHealthLocation;
  /** SourceTypes specifies the type of the sources included in the application */
  sourceTypes?: ApplicationSourceType[];
  /** ControllerNamespace indicates the namespace in which the application controller is located */
  controllerNamespace?: string;
  /** SourceHydrator stores information about the current state of source hydration */
  sourceHydrator?: SourceHydratorStatus;
}

/** Operation contains information about a requested or running operation */
export interface Operation {
  /** Sync contains parameters for the operation */
  sync?: SyncOperation;
  /** InitiatedBy contains information about who initiated the operations */
  initiatedBy?: OperationInitiator;
  /** Info is a list of informational items for this operation */
  info?: Info[];
  /** Retry controls the strategy to apply if a sync fails */
  retry?: RetryStrategy;
}

/** AppProjectSpec is the specification of an AppProject */
export interface AppProjectSpec {
  /** SourceRepos contains list of repository URLs which can be used for deployment */
  sourceRepos?: string[];
  /** Destinations contains list of destinations available for deployment */
  destinations?: ApplicationDestination[];
  /** Description contains optional project description */
  description?: string;
  /** Roles are user defined RBAC roles associated with this project */
  roles?: ProjectRole[];
  /** ClusterResourceWhitelist contains list of whitelisted cluster level resources */
  clusterResourceWhitelist?: ClusterResourceRestrictionItem[];
  /** NamespaceResourceBlacklist contains list of blacklisted namespace level resources */
  namespaceResourceBlacklist?: GroupKind[];
  /** OrphanedResources specifies if controller should monitor orphaned resources of apps in this project */
  orphanedResources?: OrphanedResourcesMonitorSettings;
  /** SyncWindows controls when syncs can be run for apps in this project */
  syncWindows?: SyncWindows;
  /** NamespaceResourceWhitelist contains list of whitelisted namespace level resources */
  namespaceResourceWhitelist?: GroupKind[];
  /**
   * SignatureKeys contains a list of PGP key IDs that commits in Git must be signed with in order to be allowed for sync
   *
   * Deprecated: Use SourceIntegrity instead. SignatureKeys will be removed with the next major version.
   */
  signatureKeys?: SignatureKey[];
  /** ClusterResourceBlacklist contains list of blacklisted cluster level resources */
  clusterResourceBlacklist?: ClusterResourceRestrictionItem[];
  /** SourceNamespaces defines the namespaces application resources are allowed to be created in */
  sourceNamespaces?: string[];
  /** PermitOnlyProjectScopedClusters determines whether destinations can only reference clusters which are project-scoped */
  permitOnlyProjectScopedClusters?: boolean;
  /** DestinationServiceAccounts holds information about the service accounts to be impersonated for the application sync operation for each destination. */
  destinationServiceAccounts?: ApplicationDestinationServiceAccount[];
  /**
   * SourceIntegrity represents a constraint on manifest sources integrity to be met before they can be used.
   * Do not access directly, use EffectiveSourceIntegrity() for correct backwards compatibility handling.
   */
  sourceIntegrity?: SourceIntegrity;
}

/** AppProjectStatus contains status information for AppProject CRs */
export interface AppProjectStatus {
  /** JWTTokensByRole contains a list of JWT tokens issued for a given role */
  jwtTokensByRole?: Record<string, JWTTokens>;
}

/** ApplicationSetSpec represents a class of application set state. */
export interface ApplicationSetSpec {
  goTemplate?: boolean;
  generators: ApplicationSetGenerator[] | null;
  template: ApplicationSetTemplate;
  syncPolicy?: ApplicationSetSyncPolicy;
  strategy?: ApplicationSetStrategy;
  preservedFields?: ApplicationPreservedFields;
  goTemplateOptions?: string[];
  /**
   * ApplyNestedSelectors enables selectors defined within the generators of two level-nested matrix or merge generators.
   *
   * Deprecated: This field is ignored, and the behavior is always enabled. The field will be removed in a future
   * version of the ApplicationSet CRD.
   */
  applyNestedSelectors?: boolean;
  ignoreApplicationDifferences?: ApplicationSetIgnoreDifferences;
  templatePatch?: string;
}

/** ApplicationSetStatus defines the observed state of ApplicationSet */
export interface ApplicationSetStatus {
  /**
   * INSERT ADDITIONAL STATUS FIELD - define observed state of cluster
   * Important: Run "make" to regenerate code after modifying this file
   */
  conditions?: ApplicationSetCondition[];
  applicationStatus?: ApplicationSetApplicationStatus[];
  /** Resources is a list of Applications resources managed by this application set. */
  resources?: ResourceStatus[];
  /**
   * ResourcesCount is the total number of resources managed by this application set. The count may be higher than actual number of items in the Resources field when
   * the number of managed resources exceeds the limit imposed by the controller (to avoid making the status field too large).
   */
  resourcesCount?: number;
  /** Health contains information about the applicationset's current health status based on the applicationset conditions */
  health?: HealthStatus;
}

/**
 * ClusterConfig is the configuration attributes. This structure is subset of the go-client
 * rest.Config with annotations added for marshalling.
 */
export interface ClusterConfig {
  /** Server requires Basic authentication */
  username?: string;
  password?: string;
  /**
   * Server requires Bearer authentication. This client will not attempt to use
   * refresh tokens for an OAuth2 flow.
   */
  bearerToken?: string;
  /** TLSClientConfig contains settings to enable transport layer security */
  tlsClientConfig: TLSClientConfig;
  /** AWSAuthConfig contains IAM authentication configuration */
  awsAuthConfig?: AWSAuthConfig;
  /** ExecProviderConfig contains configuration for an exec provider */
  execProviderConfig?: ExecProviderConfig;
  /** DisableCompression bypasses automatic GZip compression requests to the server. */
  disableCompression?: boolean;
  /** ProxyURL is the URL to the proxy to be used for all requests send to the server */
  proxyUrl?: string;
}

/** ClusterInfo contains information about the cluster */
export interface ClusterInfo {
  /** ConnectionState contains information about the connection to the cluster */
  connectionState?: ConnectionState;
  /** ServerVersion contains information about the Kubernetes version of the cluster */
  serverVersion?: string;
  /** CacheInfo contains information about the cluster cache */
  cacheInfo?: ClusterCacheInfo;
  /** ApplicationsCount is the number of applications managed by Argo CD on the cluster */
  applicationsCount: number;
  /** APIVersions contains list of API versions supported by the cluster */
  apiVersions?: string[];
}

/** ConnectionState contains information about remote resource connection state, currently used for clusters and repositories */
export interface ConnectionState {
  /** Status contains the current status indicator for the connection */
  status: ConnectionStatus;
  /** Message contains human readable information about the connection status */
  message: string;
  /** ModifiedAt contains the timestamp when this connection status has been determined */
  attemptedAt: string | null;
}

/** Repositories defines a list of Repository configurations */
export type Repositories = Repository[];

/** ResourceNode contains information about a live Kubernetes resource and its relationships with other resources. */
export interface ResourceNode extends ResourceRef {
  /**
   * ParentRefs lists the parent resources that reference this resource.
   * This helps in understanding ownership and hierarchical relationships.
   */
  parentRefs?: ResourceRef[];
  /** Info provides additional metadata or annotations about the resource. */
  info?: InfoItem[];
  /**
   * NetworkingInfo contains details about the resource's networking attributes,
   * such as ingress information and external URLs.
   */
  networkingInfo?: ResourceNetworkingInfo;
  /** ResourceVersion indicates the version of the resource, used to track changes. */
  resourceVersion?: string;
  /**
   * Images lists container images associated with the resource.
   * This is primarily useful for pods and other workload resources.
   */
  images?: string[];
  /** Health represents the health status of the resource (e.g., Healthy, Degraded, Progressing). */
  health?: HealthStatus;
  /** CreatedAt records the timestamp when the resource was created. */
  createdAt?: string;
}

/**
 * RevisionReference contains a reference to a some information that is related in some way to another commit. For now,
 * it supports only references to a commit. In the future, it may support other types of references.
 */
export interface RevisionReference {
  /** Commit contains metadata about the commit that is related in some way to another commit. */
  commit?: CommitMetadata;
}

/**
 * SourceIntegrityCheckResult represents a conclusion of the SourceIntegrity evaluation.
 * Each check performed on a source(es), holds a check item representing all checks performed.
 */
export interface SourceIntegrityCheckResult {
  /**
   * Checks holds a list of checks performed, with their eventual problems. If a check is not specified here,
   * it means it was not performed.
   */
  Checks: SourceIntegrityCheckResultItem[] | null;
}

/** HostResourceInfo represents resource usage details for a specific resource type on a host. */
export interface HostResourceInfo {
  /** ResourceName specifies the type of resource (e.g., CPU, memory, storage). */
  resourceName?: string;
  /** RequestedByApp indicates the total amount of this resource requested by the application running on the host. */
  requestedByApp?: number;
  /** RequestedByNeighbors indicates the total amount of this resource requested by other workloads on the same host. */
  requestedByNeighbors?: number;
  /** Capacity represents the total available capacity of this resource on the host. */
  capacity?: number;
}

/**
 * ResourceActionParam represents a parameter for a resource action.
 * It includes a name, value, type, and an optional default value for the parameter.
 */
export interface ResourceActionParam {
  /** Name is the name of the parameter. */
  name?: string;
}

/** KustomizeVersion holds information about additional Kustomize versions */
export interface KustomizeVersion {
  /** Name holds Kustomize version name */
  Name: string;
  /** Path holds the corresponding binary path */
  Path: string;
  /** BuildOptions that are specific to a Kustomize version */
  BuildOptions: string;
}

/** Command holds binary path and arguments list */
export interface Command {
  command?: string[];
  args?: string[];
}

/** ApplicationDestination holds information about the application's destination */
export interface ApplicationDestination {
  /** Server specifies the URL of the target cluster's Kubernetes control plane API. This must be set if Name is not set. */
  server?: string;
  /**
   * Namespace specifies the target namespace for the application's resources.
   * The namespace will only be set for namespace-scoped resources that have not set a value for .metadata.namespace
   */
  namespace?: string;
  /** Name is an alternate way of specifying the target cluster by its symbolic name. This must be set if Server is not set. */
  name?: string;
}

/** ApplicationSource contains all required information about the source of an application */
export interface ApplicationSource {
  /** RepoURL is the URL to the repository (Git or Helm) that contains the application manifests */
  repoURL: string;
  /** Path is a directory path within the Git repository, and is only valid for applications sourced from Git. */
  path?: string;
  /**
   * TargetRevision defines the revision of the source to sync the application to.
   * In case of Git, this can be commit, tag, or branch. If omitted, will equal to HEAD.
   * In case of Helm, this is a semver tag for the Chart's version.
   */
  targetRevision?: string;
  /** Helm holds helm specific options */
  helm?: ApplicationSourceHelm;
  /** Kustomize holds kustomize specific options */
  kustomize?: ApplicationSourceKustomize;
  /** Directory holds path/directory specific options */
  directory?: ApplicationSourceDirectory;
  /** Plugin holds config management plugin specific options */
  plugin?: ApplicationSourcePlugin;
  /** Chart is a Helm chart name, and must be specified for applications sourced from a Helm repo. */
  chart?: string;
  /** Ref is reference to another source within sources field. This field will not be used if used with a `source` tag. */
  ref?: string;
  /** Name is used to refer to a source and is displayed in the UI. It is used in multi-source Applications. */
  name?: string;
  /**
   * TagPrefix filters git tags to only those with this prefix before evaluating targetRevision as a semver constraint.
   * The prefix is stripped from tag names before comparison and re-added to the resolved version.
   * For example, with tagPrefix "component-b/" and targetRevision "1.0.*", tags like "component-b/1.0.0" and
   * "component-b/1.0.1" are candidates, and the constraint resolves to "component-b/1.0.1".
   */
  tagPrefix?: string;
}

/** ApplicationSources contains list of required information about the sources of an application */
export type ApplicationSources = ApplicationSource[];

export type IgnoreDifferences = ResourceIgnoreDifferences[];

export interface Info {
  name: string;
  value: string;
}

/**
 * SourceHydrator specifies a dry "don't repeat yourself" source for manifests, a sync source from which to sync
 * hydrated manifests, and an optional hydrateTo location to act as a "staging" aread for hydrated manifests.
 */
export interface SourceHydrator {
  /** DrySource specifies where the dry "don't repeat yourself" manifest source lives. */
  drySource: DrySource;
  /** SyncSource specifies where to sync hydrated manifests from. */
  syncSource: SyncSource;
  /**
   * HydrateTo specifies an optional "staging" location to push hydrated manifests to. An external system would then
   * have to move manifests to the SyncSource, e.g. by pull request.
   */
  hydrateTo?: HydrateTo;
}

/** SyncPolicy controls when a sync will be performed in response to updates in git */
export interface SyncPolicy {
  /** Automated will keep an application synced to the target revision */
  automated?: SyncPolicyAutomated;
  /** Options allow you to specify whole app sync-options */
  syncOptions?: SyncOptions;
  /** Retry controls failed sync retry behavior */
  retry?: RetryStrategy;
  /** ManagedNamespaceMetadata controls metadata in the given namespace (if CreateNamespace=true) */
  managedNamespaceMetadata?: ManagedNamespaceMetadata;
}

/** AppHealthStatus contains information about the currently observed health state of an application */
export interface AppHealthStatus {
  /** Status holds the status code of the application */
  status?: HealthStatusCode;
  /** Message is a human-readable informational message describing the health status */
  message?: string;
  /** LastTransitionTime is the time the HealthStatus was set or updated */
  lastTransitionTime?: string;
}

/** ApplicationCondition contains details about an application condition, which is usually an error or warning */
export interface ApplicationCondition {
  /** Type is an application condition type */
  type: ApplicationConditionType;
  /** Message contains human-readable message indicating details about condition */
  message: string;
  /** LastTransitionTime is the time the condition was last observed */
  lastTransitionTime?: string;
}

/** ApplicationSourceType specifies the type of the application's source */
export type ApplicationSourceType = 'Helm' | 'Kustomize' | 'Directory' | 'Plugin';

/** ApplicationSummary contains information about URLs and container images used by an application */
export interface ApplicationSummary {
  /** ExternalURLs holds all external URLs of application child resources. */
  externalURLs?: string[];
  /** Images holds all images of application child resources. */
  images?: string[];
  /** IsAppOfApps holds true if the application has any application for child resource. */
  isAppOfApps?: boolean;
}

/** OperationState contains information about state of a running operation */
export interface OperationState {
  /** Operation is the original requested operation */
  operation: Operation;
  /** Phase is the current phase of the operation */
  phase: OperationPhase;
  /** Message holds any pertinent messages when attempting to perform operation (typically errors). */
  message?: string;
  /** SyncResult is the result of a Sync operation */
  syncResult?: SyncOperationResult;
  /** StartedAt contains time of operation start */
  startedAt: string;
  /** FinishedAt contains time of operation completion */
  finishedAt?: string;
  /** RetryCount contains time of operation retries */
  retryCount?: number;
}

export type ResourceHealthLocation = string;

/** ResourceStatus holds the current synchronization and health status of a Kubernetes resource. */
export interface ResourceStatus {
  /** Group represents the API group of the resource (e.g., "apps" for Deployments). */
  group?: string;
  /** Version indicates the API version of the resource (e.g., "v1", "v1beta1"). */
  version?: string;
  /** Kind specifies the type of the resource (e.g., "Deployment", "Service"). */
  kind?: string;
  /** Namespace defines the Kubernetes namespace where the resource is located. */
  namespace?: string;
  /** Name is the unique name of the resource within the namespace. */
  name?: string;
  /** Status represents the synchronization state of the resource (e.g., Synced, OutOfSync). */
  status?: SyncStatusCode;
  /** Health indicates the health status of the resource (e.g., Healthy, Degraded, Progressing). */
  health?: HealthStatus;
  /** Hook is true if the resource is used as a lifecycle hook in an Argo CD application. */
  hook?: boolean;
  /** RequiresPruning is true if the resource needs to be pruned (deleted) as part of synchronization. */
  requiresPruning?: boolean;
  /**
   * SyncWave determines the order in which resources are applied during a sync operation.
   * Lower values are applied first.
   */
  syncWave?: number;
  /** RequiresDeletionConfirmation is true if the resource requires explicit user confirmation before deletion. */
  requiresDeletionConfirmation?: boolean;
}

/** RevisionHistories is a array of history, oldest first and newest last */
export type RevisionHistories = RevisionHistory[];

/** SourceHydratorStatus contains information about the current state of source hydration */
export interface SourceHydratorStatus {
  /** LastSuccessfulOperation holds info about the most recent successful hydration */
  lastSuccessfulOperation?: SuccessfulHydrateOperation;
  /** CurrentOperation holds the status of the hydrate operation */
  currentOperation?: HydrateOperation;
  /**
   * LastComparedDryRevision holds the resolved revision from the most recent dry source comparison.
   * This is updated on every evaluation, even when hydration is skipped due to no changes.
   */
  lastComparedDryRevision?: string;
}

/** SyncStatus contains information about the currently observed live and desired states of an application */
export interface SyncStatus {
  /** Status is the sync state of the comparison */
  status: SyncStatusCode;
  /** ComparedTo contains information about what has been compared */
  comparedTo?: ComparedTo;
  /** Revision contains information about the revision the comparison has been performed to */
  revision?: string;
  /** Revisions contains information about the revisions of multiple sources the comparison has been performed to */
  revisions?: string[];
}

/** OperationInitiator contains information about the initiator of an operation */
export interface OperationInitiator {
  /** Username contains the name of a user who started operation */
  username?: string;
  /** Automated is set to true if operation was initiated automatically by the application controller. */
  automated?: boolean;
}

/** RetryStrategy contains information about the strategy to apply when a sync failed */
export interface RetryStrategy {
  /** Limit is the maximum number of attempts for retrying a failed sync. If set to 0, no retries will be performed. */
  limit?: number;
  /** Backoff controls how to backoff on subsequent retries of failed syncs */
  backoff?: Backoff;
  /** Refresh indicates if the latest revision should be used on retry instead of the initial one (default: false) */
  refresh?: boolean;
}

/** SyncOperation contains details about a sync operation. */
export interface SyncOperation {
  /**
   * Revision is the revision (Git) or chart version (Helm) which to sync the application to
   * If omitted, will use the revision specified in app spec.
   */
  revision?: string;
  /** Prune specifies to delete resources from the cluster that are no longer tracked in git */
  prune?: boolean;
  /** DryRun specifies to perform a `kubectl apply --dry-run` without actually performing the sync */
  dryRun?: boolean;
  /** SyncStrategy describes how to perform the sync */
  syncStrategy?: SyncStrategy;
  /** Resources describes which resources shall be part of the sync */
  resources?: SyncOperationResource[];
  /**
   * Source overrides the source definition set in the application.
   * This is typically set in a Rollback operation and is nil during a Sync operation
   */
  source?: ApplicationSource;
  /** Manifests is an optional field that overrides sync source with a local directory for development */
  manifests?: string[];
  /** SyncOptions provide per-sync sync-options, e.g. Validate=false */
  syncOptions?: SyncOptions;
  /**
   * Sources overrides the source definition set in the application.
   * This is typically set in a Rollback operation and is nil during a Sync operation
   */
  sources?: ApplicationSources;
  /**
   * Revisions is the list of revision (Git) or chart version (Helm) which to sync each source in sources field for the application to
   * If omitted, will use the revision specified in app spec.
   */
  revisions?: string[];
  /** SelfHealAttemptsCount contains the number of auto-heal attempts */
  autoHealAttemptsCount?: number;
}

/** ApplicationDestinationServiceAccount holds information about the service account to be impersonated for the application sync operation. */
export interface ApplicationDestinationServiceAccount {
  /** Server specifies the URL of the target cluster's Kubernetes control plane API. */
  server: string;
  /** Namespace specifies the target namespace for the application's resources. */
  namespace?: string;
  /** DefaultServiceAccount to be used for impersonation during the sync operation */
  defaultServiceAccount: string;
}

/** ClusterResourceRestrictionItem is a cluster resource that is restricted by the project's whitelist or blacklist */
export interface ClusterResourceRestrictionItem {
  group: string;
  kind: string;
  /**
   * Name is the name of the restricted resource. Glob patterns using Go's filepath.Match syntax are supported.
   * Unlike the group and kind fields, if no name is specified, all resources of the specified group/kind are matched.
   */
  name?: string;
}

/** OrphanedResourcesMonitorSettings holds settings of orphaned resources monitoring */
export interface OrphanedResourcesMonitorSettings {
  /** Warn indicates if warning condition should be created for apps which have orphaned resources */
  warn?: boolean;
  /** Ignore contains a list of resources that are to be excluded from orphaned resources monitoring */
  ignore?: OrphanedResourceKey[];
}

/** ProjectRole represents a role that has access to a project */
export interface ProjectRole {
  /** Name is a name for this role */
  name: string;
  /** Description is a description of the role */
  description?: string;
  /** Policies Stores a list of casbin formatted strings that define access policies for the role in the project */
  policies?: string[];
  /** JWTTokens are a list of generated JWT tokens bound to this role */
  jwtTokens?: JWTToken[];
  /** Groups are a list of OIDC group claims bound to this role */
  groups?: string[];
}

/**
 * SignatureKey is the specification of a key required to verify commit signatures with
 *
 * Deprecated: Use SourceIntegrity instead. SignatureKeys will be removed with the next major version.
 */
export interface SignatureKey {
  /** The ID of the key in hexadecimal notation */
  keyID: string;
}

export interface SourceIntegrity {
  /** Git - policies for git source verification */
  git: SourceIntegrityGit | null;
}

/** SyncWindows is a collection of sync windows in this project */
export type SyncWindows = InlineSyncWindow[];

/** JWTTokens represents a list of JWT tokens */
export interface JWTTokens {
  items?: JWTToken[];
}

export interface ApplicationPreservedFields {
  annotations?: string[];
  labels?: string[];
}

/** ApplicationSetGenerator represents a generator at the top level of an ApplicationSet. */
export interface ApplicationSetGenerator {
  list?: ListGenerator;
  clusters?: ClusterGenerator;
  git?: GitGenerator;
  scmProvider?: SCMProviderGenerator;
  clusterDecisionResource?: DuckTypeGenerator;
  pullRequest?: PullRequestGenerator;
  matrix?: MatrixGenerator;
  merge?: MergeGenerator;
  /** Selector allows to post-filter all generator. */
  selector?: LabelSelector;
  plugin?: PluginGenerator;
  oci?: OciGenerator;
}

/**
 * ApplicationSetIgnoreDifferences configures how the ApplicationSet controller will ignore differences in live
 * applications when applying changes from generated applications.
 */
export type ApplicationSetIgnoreDifferences = ApplicationSetResourceIgnoreDifferences[];

/** ApplicationSetStrategy configures how generated Applications are updated in sequence. */
export interface ApplicationSetStrategy {
  type?: string;
  rollingSync?: ApplicationSetRolloutStrategy;
  /**
   * DeletionOrder allows specifying the order for deleting generated apps when progressive sync is enabled.
   * accepts values "AllAtOnce" and "Reverse"
   */
  deletionOrder?: string;
}

/**
 * ApplicationSetSyncPolicy configures how generated Applications will relate to their
 * ApplicationSet.
 */
export interface ApplicationSetSyncPolicy {
  /** PreserveResourcesOnDeletion will preserve resources on deletion. If PreserveResourcesOnDeletion is set to true, these Applications will not be deleted. */
  preserveResourcesOnDeletion?: boolean;
  /** ApplicationsSync represents the policy applied on the generated applications. Possible values are create-only, create-update, create-delete, sync */
  applicationsSync?: ApplicationsSyncPolicy;
}

/** ApplicationSetTemplate represents argocd ApplicationSpec */
export interface ApplicationSetTemplate {
  metadata: ApplicationSetTemplateMeta;
  spec: ApplicationSpec;
}

/** ApplicationSetApplicationStatus contains details about each Application managed by the ApplicationSet */
export interface ApplicationSetApplicationStatus {
  /** Application contains the name of the Application resource */
  application: string;
  /** LastTransitionTime is the time the status was last updated */
  lastTransitionTime?: string;
  /** Message contains human-readable message indicating details about the status */
  message: string;
  /** Status contains the AppSet's perceived status of the managed Application resource */
  status: ProgressiveSyncStatusCode;
  /** Step tracks which step this Application should be updated in */
  step: string;
  /** TargetRevision tracks the desired revisions the Application should be synced to. */
  targetRevisions: string[] | null;
}

/** ApplicationSetCondition contains details about an applicationset condition, which is usually an error or warning */
export interface ApplicationSetCondition {
  /** Type is an applicationset condition type */
  type: ApplicationSetConditionType;
  /** Message contains human-readable message indicating details about condition */
  message: string;
  /** LastTransitionTime is the time the condition was last observed */
  lastTransitionTime?: string;
  /** True/False/Unknown */
  status: ApplicationSetConditionStatus;
  /** Single word camelcase representing the reason for the status eg ErrorOccurred */
  reason: string;
}

/** HealthStatus contains information about the currently observed health state of a resource */
export interface HealthStatus {
  /** Status holds the status code of the resource */
  status?: HealthStatusCode;
  /** Message is a human-readable informational message describing the health status */
  message?: string;
  /**
   * LastTransitionTime is the time the HealthStatus was set or updated
   *
   * Deprecated: this field is not used and will be removed in a future release.
   */
  lastTransitionTime?: string;
}

/** AWSAuthConfig is an AWS IAM authentication configuration */
export interface AWSAuthConfig {
  /** ClusterName contains AWS cluster name */
  clusterName?: string;
  /** RoleARN contains optional role ARN. If set then AWS IAM Authenticator assume a role to perform cluster operations instead of the default AWS credential provider chain. */
  roleARN?: string;
  /** Profile contains optional role ARN. If set then AWS IAM Authenticator uses the profile to perform cluster operations instead of the default AWS credential provider chain. */
  profile?: string;
}

/**
 * ExecProviderConfig is config used to call an external command to perform cluster authentication
 * See: https://godoc.org/k8s.io/client-go/tools/clientcmd/api#ExecConfig
 */
export interface ExecProviderConfig {
  /** Command to execute */
  command?: string;
  /** Arguments to pass to the command when executing it */
  args?: string[];
  /** Env defines additional environment variables to expose to the process */
  env?: Record<string, string>;
  /** Preferred input version of the ExecInfo */
  apiVersion?: string;
  /** This text is shown to the user when the executable doesn't seem to be present */
  installHint?: string;
  /**
   * ProvideClusterInfo determines whether or not to provide cluster information,
   * which could potentially contain very large CA data, to this exec plugin as a
   * part of the KUBERNETES_EXEC_INFO environment variable.
   * Comment mirrored from k8s.io/client-go/tools/clientcmd/api.ExecConfig.ProvideClusterInfo
   */
  provideClusterInfo?: boolean;
  /**
   * Config holds cluster-specific configuration data that will be passed to the exec plugin
   * via ExecCredential.Spec.Cluster.Config. This is typically used to pass information like
   * the cluster name to credential plugins that need it for multi-cluster authentication.
   *
   * This data is sourced from the kubeconfig cluster's extensions field with the reserved key
   * "client.authentication.k8s.io/exec", as defined by the Kubernetes client authentication API.
   * Reference: https://kubernetes.io/docs/reference/config-api/kubeconfig.v1/#ExecConfig
   */
  config?: JsonObject;
}

/** TLSClientConfig contains settings to enable transport layer security */
export interface TLSClientConfig {
  /** Insecure specifies that the server should be accessed without verifying the TLS certificate. For testing only. */
  insecure: boolean;
  /**
   * ServerName is passed to the server for SNI and is used in the client to check server
   * certificates against. If ServerName is empty, the hostname used to contact the
   * server is used.
   */
  serverName?: string;
  /**
   * CertData holds PEM-encoded bytes (typically read from a client certificate file).
   * CertData takes precedence over CertFile
   */
  certData?: string;
  /**
   * KeyData holds PEM-encoded bytes (typically read from a client certificate key file).
   * KeyData takes precedence over KeyFile
   */
  keyData?: string;
  /**
   * CAData holds PEM-encoded bytes (typically read from a root certificates bundle).
   * CAData takes precedence over CAFile
   */
  caData?: string;
}

/** ClusterCacheInfo contains information about the cluster cache */
export interface ClusterCacheInfo {
  /** ResourcesCount holds number of observed Kubernetes resources */
  resourcesCount?: number;
  /** APIsCount holds number of observed Kubernetes API count */
  apisCount?: number;
  /** LastCacheSyncTime holds time of most recent cache synchronization */
  lastCacheSyncTime?: string;
}

/** ConnectionStatus represents the status indicator for a connection to a remote resource */
export type ConnectionStatus = string;

/** InfoItem contains arbitrary, human readable information about an application */
export interface InfoItem {
  /** Name is a human readable title for this piece of information. */
  name?: string;
  /** Value is human readable content. */
  value?: string;
}

/** ResourceNetworkingInfo holds networking-related information for a resource. */
export interface ResourceNetworkingInfo {
  /** TargetLabels represents labels associated with the target resources that this resource communicates with. */
  targetLabels?: Record<string, string>;
  /** TargetRefs contains references to other resources that this resource interacts with, such as Services or Pods. */
  targetRefs?: ResourceRef[];
  /** Labels holds the labels associated with this networking resource. */
  labels?: Record<string, string>;
  /** Ingress provides information about external access points (e.g., load balancer ingress) for this resource. */
  ingress?: LoadBalancerIngress[];
  /**
   * ExternalURLs holds a list of URLs that should be accessible externally.
   * This field is typically populated for Ingress resources based on their hostname rules.
   */
  externalURLs?: string[];
}

/** ResourceRef includes fields which uniquely identify a resource */
export interface ResourceRef {
  group?: string;
  version?: string;
  kind?: string;
  namespace?: string;
  name?: string;
  uid?: string;
}

/** CommitMetadata contains metadata about a commit that is related in some way to another commit. */
export interface CommitMetadata {
  /**
   * Author is the author of the commit, i.e. `git show -s --format=%an <%ae>`.
   * Must be formatted according to RFC 5322 (mail.Address.String()).
   * Comes from the Argocd-reference-commit-author trailer.
   */
  author?: string;
  /**
   * Date is the date of the commit, formatted as by `git show -s --format=%aI` (RFC 3339).
   * It can also be an empty string if the date is unknown.
   * Comes from the Argocd-reference-commit-date trailer.
   */
  date?: string;
  /**
   * Subject is the commit message subject line, i.e. `git show -s --format=%s`.
   * Comes from the Argocd-reference-commit-subject trailer.
   */
  subject?: string;
  /**
   * Body is the commit message body minus the subject line, i.e. `git show -s --format=%b`.
   * Comes from the Argocd-reference-commit-body trailer.
   */
  body?: string;
  /**
   * SHA is the commit hash.
   * Comes from the Argocd-reference-commit-sha trailer.
   */
  sha?: string;
  /**
   * RepoURL is the URL of the repository where the commit is located.
   * Comes from the Argocd-reference-commit-repourl trailer.
   * This value is not validated and should not be used to construct UI links unless it is properly
   * validated and/or sanitized first.
   */
  repoUrl?: string;
}

export interface SourceIntegrityCheckResultItem {
  /** Name of the check that is human-understandable pointing out to the kind of verification performed. */
  Name: string;
  /** Problems is a list of messages explaining why the check failed. Empty list means the check has succeeded. */
  Problems: string[] | null;
}

/** ApplicationSourceDirectory holds options for applications of type plain YAML or Jsonnet */
export interface ApplicationSourceDirectory {
  /** Recurse specifies whether to scan a directory recursively for manifests */
  recurse?: boolean;
  /** Jsonnet holds options specific to Jsonnet */
  jsonnet?: ApplicationSourceJsonnet;
  /** Exclude contains a glob pattern to match paths against that should be explicitly excluded from being used during manifest generation */
  exclude?: string;
  /** Include contains a glob pattern to match paths against that should be explicitly included during manifest generation */
  include?: string;
  /**
   * DisableExtensionFilter controls whether the built-in file-extension filter is skipped during
   * manifest generation. When false (the default), only files with a .yaml, .yml, .json, or
   * .jsonnet extension are considered as potential manifests. Set it to true to disable the filter
   * so that files with custom extensions (e.g. *.yaml.sealed) can be matched by the include/exclude
   * glob patterns instead.
   */
  disableExtensionFilter?: boolean;
}

/** ApplicationSourceHelm holds helm specific options */
export interface ApplicationSourceHelm {
  /** ValuesFiles is a list of Helm value files to use when generating a template */
  valueFiles?: string[];
  /** Parameters is a list of Helm parameters which are passed to the helm template command upon manifest generation */
  parameters?: HelmParameter[];
  /** ReleaseName is the Helm release name to use. If omitted it will use the application name */
  releaseName?: string;
  /** Values specifies Helm values to be passed to helm template, typically defined as a block. ValuesObject takes precedence over Values, so use one or the other. */
  values?: string;
  /** FileParameters are file parameters to the helm template */
  fileParameters?: HelmFileParameter[];
  /** Version is the Helm version to use for templating ("3") */
  version?: string;
  /** PassCredentials pass credentials to all domains (Helm's --pass-credentials) */
  passCredentials?: boolean;
  /** IgnoreMissingValueFiles prevents helm template from failing when valueFiles do not exist locally by not appending them to helm template --values */
  ignoreMissingValueFiles?: boolean;
  /** SkipCrds skips custom resource definition installation step (Helm's --skip-crds) */
  skipCrds?: boolean;
  /** ValuesObject specifies Helm values to be passed to helm template, defined as a map. This takes precedence over Values. */
  valuesObject?: JsonObject;
  /** Namespace is an optional namespace to template with. If left empty, defaults to the app's destination namespace. */
  namespace?: string;
  /**
   * KubeVersion specifies the Kubernetes API version to pass to Helm when templating manifests. By default, Argo CD
   * uses the Kubernetes version of the target cluster.
   */
  kubeVersion?: string;
  /**
   * APIVersions specifies the Kubernetes resource API versions to pass to Helm when templating manifests. By default,
   * Argo CD uses the API versions of the target cluster. The format is [group/]version/kind.
   */
  apiVersions?: string[];
  /** SkipTests skips test manifest installation step (Helm's --skip-tests). */
  skipTests?: boolean;
  /** SkipSchemaValidation skips JSON schema validation (Helm's --skip-schema-validation) */
  skipSchemaValidation?: boolean;
}

/** ApplicationSourceKustomize holds options specific to an Application source specific to Kustomize */
export interface ApplicationSourceKustomize {
  /** NamePrefix overrides the namePrefix in the kustomization.yaml for Kustomize apps */
  namePrefix?: string;
  /** NameSuffix overrides the nameSuffix in the kustomization.yaml for Kustomize apps */
  nameSuffix?: string;
  /** Images is a list of Kustomize image override specifications */
  images?: KustomizeImages;
  /** CommonLabels is a list of additional labels to add to rendered manifests */
  commonLabels?: Record<string, string>;
  /** Version controls which version of Kustomize to use for rendering manifests */
  version?: string;
  /** CommonAnnotations is a list of additional annotations to add to rendered manifests */
  commonAnnotations?: Record<string, string>;
  /** ForceCommonLabels specifies whether to force applying common labels to resources for Kustomize apps */
  forceCommonLabels?: boolean;
  /** ForceCommonAnnotations specifies whether to force applying common annotations to resources for Kustomize apps */
  forceCommonAnnotations?: boolean;
  /** Namespace sets the namespace that Kustomize adds to all resources */
  namespace?: string;
  /** CommonAnnotationsEnvsubst specifies whether to apply env variables substitution for annotation values */
  commonAnnotationsEnvsubst?: boolean;
  /** Replicas is a list of Kustomize Replicas override specifications */
  replicas?: KustomizeReplicas;
  /** Patches is a list of Kustomize patches */
  patches?: KustomizePatches;
  /** Components specifies a list of kustomize components to add to the kustomization before building */
  components?: string[];
  /** IgnoreMissingComponents prevents kustomize from failing when components do not exist locally by not appending them to kustomization file */
  ignoreMissingComponents?: boolean;
  /** LabelWithoutSelector specifies whether to apply common labels to resource selectors or not */
  labelWithoutSelector?: boolean;
  /**
   * KubeVersion specifies the Kubernetes API version to pass to Helm when templating manifests. By default, Argo CD
   * uses the Kubernetes version of the target cluster.
   */
  kubeVersion?: string;
  /**
   * APIVersions specifies the Kubernetes resource API versions to pass to Helm when templating manifests. By default,
   * Argo CD uses the API versions of the target cluster. The format is [group/]version/kind.
   */
  apiVersions?: string[];
  /** LabelIncludeTemplates specifies whether to apply common labels to resource templates or not */
  labelIncludeTemplates?: boolean;
}

/** ApplicationSourcePlugin holds options specific to config management plugins */
export interface ApplicationSourcePlugin {
  name?: string;
  env?: Env;
  parameters?: ApplicationSourcePluginParameters;
}

/** ResourceIgnoreDifferences contains resource filter and list of json paths which should be ignored during comparison with live state. */
export interface ResourceIgnoreDifferences {
  group?: string;
  kind: string;
  name?: string;
  namespace?: string;
  jsonPointers?: string[];
  jqPathExpressions?: string[];
  /**
   * ManagedFieldsManagers is a list of trusted managers. Fields mutated by those managers will take precedence over the
   * desired state defined in the SCM and won't be displayed in diffs
   */
  managedFieldsManagers?: string[];
}

/** DrySource specifies a location for dry "don't repeat yourself" manifest source information. */
export interface DrySource {
  /** RepoURL is the URL to the git repository that contains the application manifests */
  repoURL: string;
  /** TargetRevision defines the revision of the source to hydrate */
  targetRevision: string;
  /** Path is a directory path within the Git repository where the manifests are located */
  path: string;
  /** Helm specifies helm specific options */
  helm?: ApplicationSourceHelm;
  /** Kustomize specifies kustomize specific options */
  kustomize?: ApplicationSourceKustomize;
  /** Directory specifies path/directory specific options */
  directory?: ApplicationSourceDirectory;
  /** Plugin specifies config management plugin specific options */
  plugin?: ApplicationSourcePlugin;
}

/**
 * HydrateTo specifies a branch to which hydrated manifests should be pushed as a "staging area" before being moved to
 * the SyncSource. The repository and path are inherited from SyncSource.
 */
export interface HydrateTo {
  /** TargetBranch is the branch to which hydrated manifests should be committed */
  targetBranch: string;
}

/**
 * SyncSource specifies a location from which hydrated manifests may be synced. If RepoURL is not set, it is assumed
 * to be the same as the associated DrySource config in the SourceHydrator.
 */
export interface SyncSource {
  /**
   * TargetBranch is the branch from which hydrated manifests will be synced.
   * If HydrateTo is not set, this is also the branch to which hydrated manifests are committed.
   */
  targetBranch: string;
  /**
   * Path is a directory path within the git repository where hydrated manifests should be committed to and synced
   * from. The Path should never point to the root of the repo. If hydrateTo is set, this is just the path from which
   * hydrated manifests will be synced.
   */
  path: string;
  /**
   * RepoURL is the URL to the git repository that contains the hydrated manifests. If not set, defaults to
   * the DrySource.RepoURL.
   */
  repoURL?: string;
}

export interface ManagedNamespaceMetadata {
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

export type SyncOptions = string[];

/** SyncPolicyAutomated controls the behavior of an automated sync */
export interface SyncPolicyAutomated {
  /** Prune specifies whether to delete resources from the cluster that are not found in the sources anymore as part of automated sync (default: false) */
  prune?: boolean;
  /** SelfHeal specifies whether to revert resources back to their desired state upon modification in the cluster (default: false) */
  selfHeal?: boolean;
  /** AllowEmpty allows apps have zero live resources (default: false) */
  allowEmpty?: boolean;
  /** Enable allows apps to explicitly control automated sync */
  enabled?: boolean;
}

/**
 * ApplicationConditionType represents type of application condition. Type name has following convention:
 * suffix "Error" means error condition
 * suffix "Warning" means warning condition
 * suffix "Info" means informational condition
 */
export type ApplicationConditionType = string;

/** SyncOperationResult represent result of sync operation */
export interface SyncOperationResult {
  /** Resources contains a list of sync result items for each individual resource in a sync operation */
  resources?: ResourceResults;
  /** Revision holds the revision this sync operation was performed to */
  revision: string;
  /** Source records the application source information of the sync, used for comparing auto-sync */
  source?: ApplicationSource;
  /** Source records the application source information of the sync, used for comparing auto-sync */
  sources?: ApplicationSources;
  /** Revisions holds the revision this sync operation was performed for respective indexed source in sources field */
  revisions?: string[];
  /** ManagedNamespaceMetadata contains the current sync state of managed namespace metadata */
  managedNamespaceMetadata?: ManagedNamespaceMetadata;
}

/** SyncStatusCode is a type which represents possible comparison results */
export type SyncStatusCode = 'Unknown' | 'Synced' | 'OutOfSync';

/** RevisionHistory contains history information about a previous sync */
export interface RevisionHistory {
  /** Revision holds the revision the sync was performed against */
  revision?: string;
  /** DeployedAt holds the time the sync operation completed */
  deployedAt: string;
  /** ID is an auto incrementing identifier of the RevisionHistory */
  id: number;
  /** Source is a reference to the application source used for the sync operation */
  source?: ApplicationSource;
  /** DeployStartedAt holds the time the sync operation started */
  deployStartedAt?: string;
  /** Sources is a reference to the application sources used for the sync operation */
  sources?: ApplicationSources;
  /** Revisions holds the revision of each source in sources field the sync was performed against */
  revisions?: string[];
  /** InitiatedBy contains information about who initiated the operations */
  initiatedBy?: OperationInitiator;
}

/** HydrateOperation contains information about the most recent hydrate operation */
export interface HydrateOperation {
  /** StartedAt indicates when the hydrate operation started */
  startedAt?: string;
  /** FinishedAt indicates when the hydrate operation finished */
  finishedAt?: string;
  /** Phase indicates the status of the hydrate operation */
  phase: HydrateOperationPhase;
  /** Message contains a message describing the current status of the hydrate operation */
  message: string;
  /** DrySHA holds the resolved revision (sha) of the dry source as of the most recent reconciliation */
  drySHA?: string;
  /** HydratedSHA holds the resolved revision (sha) of the hydrated source as of the most recent reconciliation */
  hydratedSHA?: string;
  /** SourceHydrator holds the hydrator config used for the hydrate operation */
  sourceHydrator?: SourceHydrator;
}

/** SuccessfulHydrateOperation contains information about the most recent successful hydrate operation */
export interface SuccessfulHydrateOperation {
  /** DrySHA holds the resolved revision (sha) of the dry source as of the most recent reconciliation */
  drySHA?: string;
  /** HydratedSHA holds the resolved revision (sha) of the hydrated source as of the most recent reconciliation */
  hydratedSHA?: string;
  /** SourceHydrator holds the hydrator config used for the hydrate operation */
  sourceHydrator?: SourceHydrator;
}

/** ComparedTo contains application source and target which was used for resources comparison */
export interface ComparedTo {
  /** Source is a reference to the application's source used for comparison */
  source?: ApplicationSource;
  /** Destination is a reference to the application's destination used for comparison */
  destination: ApplicationDestination;
  /** Sources is a reference to the application's multiple sources used for comparison */
  sources?: ApplicationSources;
  /** IgnoreDifferences is a reference to the application's ignored differences used for comparison */
  ignoreDifferences?: IgnoreDifferences;
}

/** Backoff is the backoff strategy to use on subsequent retries for failing syncs */
export interface Backoff {
  /** Duration is the amount to back off. Default unit is seconds, but could also be a duration (e.g. "2m", "1h") */
  duration?: string;
  /** Factor is a factor to multiply the base duration after each failed retry */
  factor?: number;
  /** MaxDuration is the maximum amount of time allowed for the backoff strategy */
  maxDuration?: string;
}

/** SyncOperationResource contains resources to sync. */
export interface SyncOperationResource {
  group?: string;
  kind: string;
  name: string;
  namespace?: string;
}

/** SyncStrategy controls the manner in which a sync is performed */
export interface SyncStrategy {
  /** Apply will perform a `kubectl apply` to perform the sync. */
  apply?: SyncStrategyApply;
  /** Hook will submit any referenced resources to perform the sync. This is the default strategy */
  hook?: SyncStrategyHook;
}

/** OrphanedResourceKey is a reference to a resource to be ignored from */
export interface OrphanedResourceKey {
  group?: string;
  kind?: string;
  name?: string;
}

/** JWTToken holds the issuedAt and expiresAt values of a token */
export interface JWTToken {
  iat: number;
  exp?: number;
  id?: string;
}

export interface SourceIntegrityGit {
  policies: SourceIntegrityGitPolicy[] | null;
}

/** InlineSyncWindow contains the kind, time, duration and attributes that are used to assign the syncWindows to apps */
export interface InlineSyncWindow {
  /** Kind defines if the window allows or blocks syncs */
  kind?: string;
  /** Schedule is the time the window will begin, specified in cron format */
  schedule?: string;
  /** Duration is the amount of time the sync window will be open */
  duration?: string;
  /** Applications contains a list of applications that the window will apply to */
  applications?: string[];
  /** Namespaces contains a list of namespaces that the window will apply to */
  namespaces?: string[];
  /** Clusters contains a list of clusters that the window will apply to */
  clusters?: string[];
  /** ManualSync enables manual syncs when they would otherwise be blocked */
  manualSync?: boolean;
  /** TimeZone of the sync that will be applied to the schedule */
  timeZone?: string;
  /** UseAndOperator use AND operator for matching applications, namespaces and clusters instead of the default OR operator */
  andOperator?: boolean;
  /** Description of the sync that will be applied to the schedule, can be used to add any information such as a ticket number for example */
  description?: string;
  /**
   * SyncOverrun allows ongoing syncs to continue in two scenarios:
   * For deny windows: allows syncs that started before the deny window became active to continue running
   * For allow windows: allows syncs that started during the allow window to continue after the window ends
   */
  syncOverrun?: boolean;
}

/** ClusterGenerator defines a generator to match against clusters registered with ArgoCD. */
export interface ClusterGenerator {
  /**
   * Selector defines a label selector to match against all clusters registered with ArgoCD.
   * Clusters today are stored as Kubernetes Secrets, thus the Secret labels will be used
   * for matching the selector.
   */
  selector?: LabelSelector;
  template?: ApplicationSetTemplate;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
  /** returns the clusters a single 'clusters' value in the template */
  flatList?: boolean;
}

/** DuckType defines a generator to match against clusters registered with ArgoCD. */
export interface DuckTypeGenerator {
  /**
   * ConfigMapRef is a ConfigMap with the duck type definitions needed to retrieve the data
   *              this includes apiVersion(group/version), kind, matchKey and validation settings
   * Name is the resource name of the kind, group and version, defined in the ConfigMapRef
   * RequeueAfterSeconds is how long before the duckType will be rechecked for a change
   */
  configMapRef: string;
  name?: string;
  requeueAfterSeconds?: number;
  labelSelector?: LabelSelector;
  template?: ApplicationSetTemplate;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
}

export interface GitGenerator {
  repoURL: string;
  directories?: GitDirectoryGeneratorItem[];
  files?: GitFileGeneratorItem[];
  revision: string;
  requeueAfterSeconds?: number;
  template?: ApplicationSetTemplate;
  pathParamPrefix?: string;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
}

/** ListGenerator include items info */
export interface ListGenerator {
  elements: unknown[] | null;
  template?: ApplicationSetTemplate;
  elementsYaml?: string;
}

/**
 * MatrixGenerator generates the cartesian product of two sets of parameters. The parameters are defined by two nested
 * generators.
 */
export interface MatrixGenerator {
  generators: ApplicationSetNestedGenerator[] | null;
  template?: ApplicationSetTemplate;
}

/**
 * MergeGenerator merges the output of two or more generators. Where the values for all specified merge keys are equal
 * between two sets of generated parameters, the parameter sets will be merged with the parameters from the latter
 * generator taking precedence. Parameter sets with merge keys not present in the base generator's params will be
 * ignored.
 * For example, if the first generator produced [{a: '1', b: '2'}, {c: '1', d: '1'}] and the second generator produced
 * [{'a': 'override'}], the united parameters for merge keys = ['a'] would be
 * [{a: 'override', b: '1'}, {c: '1', d: '1'}].
 *
 * MergeGenerator supports template overriding. If a MergeGenerator is one of multiple top-level generators, its
 * template will be merged with the top-level generator before the parameters are applied.
 */
export interface MergeGenerator {
  generators: ApplicationSetNestedGenerator[] | null;
  mergeKeys: string[] | null;
  template?: ApplicationSetTemplate;
}

export interface OciGenerator {
  repoURL: string;
  directories?: OciDirectoryGeneratorItem[];
  files?: OciFileGeneratorItem[];
  revision: string;
  requeueAfterSeconds?: number;
  template?: ApplicationSetTemplate;
  pathParamPrefix?: string;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
}

/** PluginGenerator defines connection info specific to Plugin. */
export interface PluginGenerator {
  configMapRef: PluginConfigMapRef;
  input?: PluginInput;
  /** RequeueAfterSeconds determines how long the ApplicationSet controller will wait before reconciling the ApplicationSet again. */
  requeueAfterSeconds?: number;
  template?: ApplicationSetTemplate;
  /**
   * Values contains key/value pairs which are passed directly as parameters to the template. These values will not be
   * sent as parameters to the plugin.
   */
  values?: Record<string, string>;
}

/** PullRequestGenerator defines a generator that scrapes a PullRequest API to find candidate pull requests. */
export interface PullRequestGenerator {
  /** Which provider to use and config for it. */
  github?: PullRequestGeneratorGithub;
  gitlab?: PullRequestGeneratorGitLab;
  gitea?: PullRequestGeneratorGitea;
  bitbucketServer?: PullRequestGeneratorBitbucketServer;
  /** Filters for which pull requests should be considered. */
  filters?: PullRequestGeneratorFilter[];
  /** Standard parameters. */
  requeueAfterSeconds?: number;
  template?: ApplicationSetTemplate;
  bitbucket?: PullRequestGeneratorBitbucket;
  /** Additional provider to use and config for it. */
  azuredevops?: PullRequestGeneratorAzureDevOps;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
  /** ContinueOnRepoNotFoundError is a flag to continue the ApplicationSet Pull Request generator parameters generation even if the repository is not found. */
  continueOnRepoNotFoundError?: boolean;
}

/** SCMProviderGenerator defines a generator that scrapes a SCMaaS API to find candidate repos. */
export interface SCMProviderGenerator {
  /** Which provider to use and config for it. */
  github?: SCMProviderGeneratorGithub;
  gitlab?: SCMProviderGeneratorGitlab;
  bitbucket?: SCMProviderGeneratorBitbucket;
  bitbucketServer?: SCMProviderGeneratorBitbucketServer;
  gitea?: SCMProviderGeneratorGitea;
  azureDevOps?: SCMProviderGeneratorAzureDevOps;
  /** Filters for which repos should be considered. */
  filters?: SCMProviderGeneratorFilter[];
  /**
   * Which protocol to use for the SCM URL. Default is provider-specific but ssh if possible. Not all providers
   * necessarily support all protocols.
   */
  cloneProtocol?: string;
  /** Standard parameters. */
  requeueAfterSeconds?: number;
  template?: ApplicationSetTemplate;
  /** Values contains key/value pairs which are passed directly as parameters to the template */
  values?: Record<string, string>;
  awsCodeCommit?: SCMProviderGeneratorAWSCodeCommit;
}

/**
 * ApplicationSetResourceIgnoreDifferences configures how the ApplicationSet controller will ignore differences in live
 * applications when applying changes from generated applications.
 */
export interface ApplicationSetResourceIgnoreDifferences {
  /** Name is the name of the application to ignore differences for. If not specified, the rule applies to all applications. */
  name?: string;
  /** JSONPointers is a list of JSON pointers to fields to ignore differences for. */
  jsonPointers?: string[];
  /** JQPathExpressions is a list of JQ path expressions to fields to ignore differences for. */
  jqPathExpressions?: string[];
}

export interface ApplicationSetRolloutStrategy {
  steps?: ApplicationSetRolloutStep[];
}

/**
 * ApplicationsSyncPolicy representation
 * "create-only" means applications are only created. If the generator's result contains update, applications won't be updated
 * "create-update" means applications are only created/Updated. If the generator's result contains update, applications will be updated, but not deleted
 * "create-delete" means applications are only created/deleted. If the generator's result contains update, applications won't be updated, if it results in deleted applications, the applications will be deleted
 * "sync" means create/update/deleted. If the generator's result contains update, applications will be updated, if it results in deleted applications, the applications will be deleted
 * If no ApplicationsSyncPolicy is defined, it defaults it to sync
 */
export type ApplicationsSyncPolicy = 'create-only' | 'create-update' | 'create-delete' | 'sync';

/**
 * ApplicationSetTemplateMeta represents the Argo CD application fields that may
 * be used for Applications generated from the ApplicationSet (based on metav1.ObjectMeta)
 */
export interface ApplicationSetTemplateMeta {
  name?: string;
  namespace?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  finalizers?: string[];
}

/** Represents resource health status */
export type ProgressiveSyncStatusCode = 'Waiting' | 'Pending' | 'Progressing' | 'Healthy';

/** ApplicationSetConditionStatus is a type which represents possible comparison results */
export type ApplicationSetConditionStatus = 'True' | 'False' | 'Unknown';

/**
 * ApplicationSetConditionType represents type of application condition. Type name has following convention:
 * prefix "Error" means error condition
 * prefix "Warning" means warning condition
 * prefix "Info" means informational condition
 */
export type ApplicationSetConditionType =
  | 'ErrorOccurred'
  | 'ParametersGenerated'
  | 'ResourcesUpToDate'
  | 'RolloutProgressing'
  | 'InvalidRolloutConfig';

/** ApplicationSourceJsonnet holds options specific to applications of type Jsonnet */
export interface ApplicationSourceJsonnet {
  /** ExtVars is a list of Jsonnet External Variables */
  extVars?: JsonnetVar[];
  /** TLAS is a list of Jsonnet Top-level Arguments */
  tlas?: JsonnetVar[];
  /** Additional library search dirs */
  libs?: string[];
}

/** HelmFileParameter is a file parameter that's passed to helm template during manifest generation */
export interface HelmFileParameter {
  /** Name is the name of the Helm parameter */
  name?: string;
  /** Path is the path to the file containing the values for the Helm parameter */
  path?: string;
}

/** HelmParameter is a parameter that's passed to helm template during manifest generation */
export interface HelmParameter {
  /** Name is the name of the Helm parameter */
  name?: string;
  /** Value is the value for the Helm parameter */
  value?: string;
  /** ForceString determines whether to tell Helm to interpret booleans and numbers as strings */
  forceString?: boolean;
}

/** KustomizeImages is a list of Kustomize images */
export type KustomizeImages = KustomizeImage[];

export type KustomizePatches = KustomizePatch[];

export type KustomizeReplicas = KustomizeReplica[];

export type ApplicationSourcePluginParameters = ApplicationSourcePluginParameter[];

/** Env is a list of environment variable entries */
export type Env = EnvEntry[];

/** ResourceResults defines a list of resource results for a given operation */
export type ResourceResults = ResourceResult[];

/** HydrateOperationPhase indicates the status of a hydrate operation */
export type HydrateOperationPhase = 'Unknown' | 'Hydrating' | 'Failed' | 'Hydrated';

/** SyncStrategyApply uses `kubectl apply` to perform the apply */
export interface SyncStrategyApply {
  /**
   * Force indicates whether or not to supply the --force flag to `kubectl apply`.
   * The --force flag deletes and re-create the resource, when PATCH encounters conflict and has
   * retried for 5 times.
   */
  force?: boolean;
}

/**
 * SyncStrategyHook will perform a sync using hooks annotations.
 * If no hook annotation is specified falls back to `kubectl apply`.
 */
export interface SyncStrategyHook extends SyncStrategyApply {}

export interface SourceIntegrityGitPolicy {
  /** List of repository criteria restricting repositories the policy will apply to */
  repos: SourceIntegrityGitPolicyRepo[] | null;
  /** Verify GPG commit/tag signatures */
  gpg: SourceIntegrityGitPolicyGPG | null;
}

export interface GitDirectoryGeneratorItem {
  path: string;
  exclude?: boolean;
}

export interface GitFileGeneratorItem {
  path: string;
  exclude?: boolean;
}

/**
 * ApplicationSetNestedGenerator represents a generator nested within a combination-type generator (MatrixGenerator or
 * MergeGenerator).
 */
export interface ApplicationSetNestedGenerator {
  list?: ListGenerator;
  clusters?: ClusterGenerator;
  git?: GitGenerator;
  scmProvider?: SCMProviderGenerator;
  clusterDecisionResource?: DuckTypeGenerator;
  pullRequest?: PullRequestGenerator;
  /** Matrix should have the form of NestedMatrixGenerator */
  matrix?: unknown;
  /** Merge should have the form of NestedMergeGenerator */
  merge?: unknown;
  /** Selector allows to post-filter all generator. */
  selector?: LabelSelector;
  plugin?: PluginGenerator;
  oci?: OciGenerator;
}

export interface OciDirectoryGeneratorItem {
  path: string;
  exclude?: boolean;
}

export interface OciFileGeneratorItem {
  path: string;
  exclude?: boolean;
}

export interface PluginConfigMapRef {
  /** Name of the ConfigMap */
  name: string;
}

export interface PluginInput {
  /**
   * Parameters contains the information to pass to the plugin. It is a map. The keys must be strings, and the
   * values can be any type.
   */
  parameters?: PluginParameters;
}

/** PullRequestGeneratorAzureDevOps defines connection info specific to AzureDevOps. */
export interface PullRequestGeneratorAzureDevOps {
  /** Azure DevOps org to scan. Required. */
  organization: string;
  /** Azure DevOps project name to scan. Required. */
  project: string;
  /** Azure DevOps repo name to scan. Required. */
  repo: string;
  /** The Azure DevOps API URL to talk to. If blank, use https://dev.azure.com/. */
  api?: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** Labels is used to filter the PRs that you want to target */
  labels?: string[];
}

/** PullRequestGeneratorBitbucket defines connection info specific to Bitbucket. */
export interface PullRequestGeneratorBitbucket {
  /** Workspace to scan. Required. */
  owner: string;
  /** Repo name to scan. Required. */
  repo: string;
  /** The Bitbucket REST API URL to talk to. If blank, uses https://api.bitbucket.org/2.0. */
  api?: string;
  /** Credentials for Basic auth */
  basicAuth?: BasicAuthBitbucketServer;
  /** Credentials for AppToken (Bearer auth) */
  bearerToken?: BearerTokenBitbucketCloud;
}

/** PullRequestGeneratorBitbucketServer defines connection info specific to BitbucketServer. */
export interface PullRequestGeneratorBitbucketServer {
  /** Project to scan. Required. */
  project: string;
  /** Repo name to scan. Required. */
  repo: string;
  /** The Bitbucket REST API URL to talk to e.g. https://bitbucket.org/rest Required. */
  api: string;
  /** Credentials for Basic auth */
  basicAuth?: BasicAuthBitbucketServer;
  /** Credentials for AccessToken (Bearer auth) */
  bearerToken?: BearerTokenBitbucket;
  /** Allow self-signed TLS / Certificates; default: false */
  insecure?: boolean;
  /** ConfigMap key holding the trusted certificates */
  caRef?: ConfigMapKeyRef;
}

/**
 * PullRequestGeneratorFilter is a single pull request filter.
 * If multiple filter types are set on a single struct, they will be AND'd together. All filters must
 * pass for a pull request to be included.
 */
export interface PullRequestGeneratorFilter {
  branchMatch?: string;
  targetBranchMatch?: string;
  titleMatch?: string;
}

/** PullRequestGeneratorGitLab defines connection info specific to GitLab. */
export interface PullRequestGeneratorGitLab {
  /** GitLab project to scan. Required. */
  project: string;
  /** The GitLab API URL to talk to. If blank, uses https://gitlab.com/. */
  api?: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** Labels is used to filter the MRs that you want to target */
  labels?: string[];
  /**
   * PullRequestState is an additional MRs filter to get only those with a certain state. Default: "" (all states).
   * Valid values: opened, closed, merged, locked".
   */
  pullRequestState?: string;
  /** Skips validating the SCM provider's TLS certificate - useful for self-signed certificates.; default: false */
  insecure?: boolean;
  /** ConfigMap key holding the trusted certificates */
  caRef?: ConfigMapKeyRef;
}

/** PullRequestGeneratorGitea defines connection info specific to Gitea. */
export interface PullRequestGeneratorGitea {
  /** Gitea org or user to scan. Required. */
  owner: string;
  /** Gitea repo name to scan. Required. */
  repo: string;
  /** The Gitea API URL to talk to. Required */
  api: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** Allow insecure tls, for self-signed certificates; default: false. */
  insecure?: boolean;
  /** Labels is used to filter the PRs that you want to target */
  labels?: string[];
}

/** PullRequestGeneratorGithub defines connection info specific to GitHub. */
export interface PullRequestGeneratorGithub {
  /** GitHub org or user to scan. Required. */
  owner: string;
  /** GitHub repo name to scan. Required. */
  repo: string;
  /** The GitHub API URL to talk to. If blank, use https://api.github.com/. */
  api?: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** AppSecretName is a reference to a GitHub App repo-creds secret with permission to access pull requests. */
  appSecretName?: string;
  /** Labels is used to filter the PRs that you want to target */
  labels?: string[];
}

/** SCMProviderGeneratorAWSCodeCommit defines connection info specific to AWS CodeCommit. */
export interface SCMProviderGeneratorAWSCodeCommit {
  /** TagFilters provides the tag filter(s) for repo discovery */
  tagFilters?: TagFilter[];
  /**
   * Role provides the AWS IAM role to assume, for cross-account repo discovery
   * if not provided, AppSet controller will use its pod/node identity to discover.
   */
  role?: string;
  /**
   * Region provides the AWS region to discover repos.
   * if not provided, AppSet controller will infer the current region from environment.
   */
  region?: string;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
}

/** SCMProviderGeneratorAzureDevOps defines connection info specific to Azure DevOps. */
export interface SCMProviderGeneratorAzureDevOps {
  /** Azure Devops organization. Required. E.g. "my-organization". */
  organization: string;
  /** The URL to Azure DevOps. If blank, use https://dev.azure.com. */
  api?: string;
  /** Azure Devops team project. Required. E.g. "my-team". */
  teamProject: string;
  /** The Personal Access Token (PAT) to use when connecting. Required. */
  accessTokenRef: SecretRef | null;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
}

/** SCMProviderGeneratorBitbucket defines connection info specific to Bitbucket Cloud (API version 2). */
export interface SCMProviderGeneratorBitbucket {
  /** Bitbucket workspace to scan. Required. */
  owner: string;
  /** Bitbucket user to use when authenticating.  Should have a "member" role to be able to read all repositories and branches.  Required */
  user: string;
  /** The app password to use for the user.  Required. See: https://support.atlassian.com/bitbucket-cloud/docs/app-passwords/ */
  appPasswordRef: SecretRef | null;
  /** Scan all branches instead of just the main branch. */
  allBranches?: boolean;
}

/** SCMProviderGeneratorBitbucketServer defines connection info specific to Bitbucket Server. */
export interface SCMProviderGeneratorBitbucketServer {
  /** Project to scan. Required. */
  project: string;
  /** The Bitbucket Server REST API URL to talk to. Required. */
  api: string;
  /** Credentials for Basic auth */
  basicAuth?: BasicAuthBitbucketServer;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
  /** Credentials for AccessToken (Bearer auth) */
  bearerToken?: BearerTokenBitbucket;
  /** Allow self-signed TLS / Certificates; default: false */
  insecure?: boolean;
  /** ConfigMap key holding the trusted certificates */
  caRef?: ConfigMapKeyRef;
}

/**
 * SCMProviderGeneratorFilter is a single repository filter.
 * If multiple filter types are set on a single struct, they will be AND'd together. All filters must
 * pass for a repo to be included.
 */
export interface SCMProviderGeneratorFilter {
  /** A regex for repo names. */
  repositoryMatch?: string;
  /** An array of paths, all of which must exist. */
  pathsExist?: string[];
  /** An array of paths, all of which must not exist. */
  pathsDoNotExist?: string[];
  /** A regex which must match at least one label. */
  labelMatch?: string;
  /** A regex which must match the branch name. */
  branchMatch?: string;
}

/** SCMProviderGeneratorGitea defines a connection info specific to Gitea. */
export interface SCMProviderGeneratorGitea {
  /** Gitea organization or user to scan. Required. */
  owner: string;
  /** The Gitea URL to talk to. For example https://gitea.mydomain.com/. */
  api: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
  /** Allow self-signed TLS / Certificates; default: false */
  insecure?: boolean;
  /** Exclude repositories that are archived. */
  excludeArchivedRepos?: boolean;
}

/** SCMProviderGeneratorGithub defines connection info specific to GitHub. */
export interface SCMProviderGeneratorGithub {
  /** GitHub org to scan. Required. */
  organization: string;
  /** The GitHub API URL to talk to. If blank, use https://api.github.com/. */
  api?: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** AppSecretName is a reference to a GitHub App repo-creds secret. */
  appSecretName?: string;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
  /** Exclude repositories that are archived. */
  excludeArchivedRepos?: boolean;
}

/** SCMProviderGeneratorGitlab defines connection info specific to Gitlab. */
export interface SCMProviderGeneratorGitlab {
  /** Gitlab group to scan. Required.  You can use either the project id (recommended) or the full namespaced path. */
  group: string;
  /** Recurse through subgroups (true) or scan only the base group (false).  Defaults to "false" */
  includeSubgroups?: boolean;
  /** The Gitlab API URL to talk to. */
  api?: string;
  /** Authentication token reference. */
  tokenRef?: SecretRef;
  /** Scan all branches instead of just the default branch. */
  allBranches?: boolean;
  /** Skips validating the SCM provider's TLS certificate - useful for self-signed certificates.; default: false */
  insecure?: boolean;
  /** When recursing through subgroups, also include shared Projects (true) or scan only the subgroups under same path (false).  Defaults to "true" */
  includeSharedProjects?: boolean;
  /** Filter repos list based on Gitlab Topic. */
  topic?: string;
  /** ConfigMap key holding the trusted certificates */
  caRef?: ConfigMapKeyRef;
  /** Include repositories that are archived. */
  includeArchivedRepos?: boolean;
}

export interface ApplicationSetRolloutStep {
  matchExpressions?: ApplicationMatchExpression[];
  maxUpdate?: number | string;
}

/** JsonnetVar represents a variable to be passed to jsonnet during manifest generation */
export interface JsonnetVar {
  name: string;
  value: string;
  code?: boolean;
}

/** KustomizeImage represents a Kustomize image definition in the format [old_image_name=]<image_name>:<image_tag> */
export type KustomizeImage = string;

export interface KustomizePatch {
  path?: string;
  patch?: string;
  target?: KustomizeSelector;
  options?: Record<string, boolean>;
}

export interface KustomizeReplica {
  /** Name of Deployment or StatefulSet */
  name: string;
  /** Number of replicas */
  count: number | string;
}

export interface ApplicationSourcePluginParameter {
  /** Name is the name identifying a parameter. */
  name?: string;
  /** String_ is the value of a string type parameter. */
  string?: string;
}

/** EnvEntry represents an entry in the application's environment */
export interface EnvEntry {
  /** Name is the name of the variable, usually expressed in uppercase */
  name: string;
  /** Value is the value of the variable */
  value: string;
}

/** ResourceResult holds the operation result details of a specific resource */
export interface ResourceResult {
  /** Group specifies the API group of the resource */
  group: string;
  /** Version specifies the API version of the resource */
  version: string;
  /** Kind specifies the API kind of the resource */
  kind: string;
  /** Namespace specifies the target namespace of the resource */
  namespace: string;
  /** Name specifies the name of the resource */
  name: string;
  /** Status holds the final result of the sync. Will be empty if the resources is yet to be applied/pruned and is always zero-value for hooks */
  status?: ResultCode;
  /** Message contains an informational or error message for the last sync OR operation */
  message?: string;
  /** HookType specifies the type of the hook. Empty for non-hook resources */
  hookType?: HookType;
  /**
   * HookPhase contains the state of any operation associated with this resource OR hook
   * This can also contain values for non-hook resources.
   */
  hookPhase?: OperationPhase;
  /** SyncPhase indicates the particular phase of the sync that this result was acquired in */
  syncPhase?: SyncPhase;
  /** Images contains the images related to the ResourceResult */
  images?: string[];
}

/**
 * SourceIntegrityGitPolicyGPG verifies that the commit(s) are both correctly signed by a key in the repo-server keyring,
 * and that they are signed by one of the key listed in Keys.
 *
 * This policy can be deactivated through the ARGOCD_GPG_ENABLED environment variable.
 *
 * Note the listing of problematic commits/signatures reported when "strict" mode validation fails may not be complete.
 * This means that a user that has addressed all problems reported by source integrity check can run into
 * further problematic signatures on a subsequent attempt. That happens namely when history contains seal commits signed
 * with gpg keys that are in the keyring, but not listed in Keys.
 */
export interface SourceIntegrityGitPolicyGPG {
  mode: SourceIntegrityGitPolicyGPGMode;
  /** List of key IDs to trust. The keys need to be in the repository server keyring. */
  keys: string[] | null;
}

export interface SourceIntegrityGitPolicyRepo {
  /** URL specifier, glob. */
  url: string;
}

export type PluginParameters = Record<string, unknown>;

/** SecretRef struct for a reference to a secret key. */
export interface SecretRef {
  secretName: string;
  key: string;
}

/** BasicAuthBitbucketServer defines the username/(password or personal access token) for Basic auth. */
export interface BasicAuthBitbucketServer {
  /** Username for Basic auth */
  username: string;
  /** Password (or personal access token) reference. */
  passwordRef: SecretRef | null;
}

/** BearerTokenBitbucketCloud defines the Bearer token for BitBucket AppToken auth. */
export interface BearerTokenBitbucketCloud {
  /** Password (or personal access token) reference. */
  tokenRef: SecretRef | null;
}

/** BearerTokenBitbucket defines the Bearer token for BitBucket AppToken auth. */
export interface BearerTokenBitbucket {
  /** Password (or personal access token) reference. */
  tokenRef: SecretRef | null;
}

/** ConfigMapKeyRef struct for a reference to a configmap key. */
export interface ConfigMapKeyRef {
  configMapName: string;
  key: string;
}

export interface TagFilter {
  key: string;
  value?: string;
}

export interface ApplicationMatchExpression {
  key?: string;
  operator?: string;
  values?: string[];
}

export interface KustomizeSelector extends KustomizeResId {
  annotationSelector?: string;
  labelSelector?: string;
}

export interface OptionalArray {
  /** Array is the value of an array type parameter. */
  array: string[] | null;
}

export interface OptionalMap {
  /** Map is the value of a map type parameter. */
  map: Record<string, string>;
}

export type SourceIntegrityGitPolicyGPGMode = string;

export interface KustomizeResId extends KustomizeGvk {
  name?: string;
  namespace?: string;
}

export interface KustomizeGvk {
  group?: string;
  version?: string;
  kind?: string;
}
