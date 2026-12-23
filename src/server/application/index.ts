/** `application.ApplicationService`: applications, their resources and what users do with them. */
import type {
  Application,
  ApplicationList,
  ApplicationSpec,
  ApplicationTree,
  ApplicationWatchEvent,
  ChartDetails,
  OCIMetadata,
  RevisionMetadata,
} from '../../api/types.ts';
import type { ManifestResponse } from '../../repo/types.ts';
import type { ApplicationService, messages, ServerCall, ServerExtra } from '../../rpc/index.ts';
import { listResourceActions, runResourceAction, runResourceActionV2 } from './actions.ts';
import { Broadcaster } from './broadcaster.ts';
import {
  createApplication,
  deleteApplication,
  patchApplication,
  updateApplication,
  updateSpec,
} from './change.ts';
import type { ApplicationContext, Parts, User } from './context.ts';
import { ApplicationFinder } from './finder.ts';
import { listLinks, listResourceLinks } from './links.ts';
import { listApplications, watchApplications } from './list.ts';
import { getManifests, getManifestsWithFiles } from './manifests.ts';
import { ApplicationObjects } from './objects.ts';
import {
  getSyncWindows,
  rollBack,
  type SyncSettings,
  syncApplication,
  terminateOperation,
} from './operations.ts';
import { podLogs } from './pod-logs.ts';
import { getApplication } from './refresh.ts';
import {
  deleteResource,
  getManagedResources,
  getResource,
  getResourceTree,
  listResourceEvents,
  patchResource,
  watchResourceTree,
} from './resources.ts';
import { getOciMetadata, getRevisionChartDetails, getRevisionMetadata } from './revisions.ts';
import { diffOnServer } from './server-side-diff.ts';
import { ApplicationStates } from './state.ts';

export type { ApplicationContext } from './context.ts';

/** Options of {@link ApplicationServer}. */
export interface ApplicationServerOptions extends SyncSettings {
  /** How many events may wait for a client that watches applications; 1000 by default. */
  readonly watchBufferSize?: number | undefined;
}

/** Implements the service. It has to be closed. */
export class ApplicationServer implements ApplicationService<ServerExtra>, Disposable {
  readonly #parts: Parts;
  readonly #options: ApplicationServerOptions;

  constructor(context: ApplicationContext, options: ApplicationServerOptions = { isReplaceAllowed: true }) {
    const { applications, kube, logger } = context;
    const objects = new ApplicationObjects(kube);
    // The state of an application that was never compared leads to a refresh.
    const states = new ApplicationStates(context, ({ metadata: { name = '', namespace = '' } }, call) =>
      getApplication(this.#parts, { name, appNamespace: namespace, refresh: 'normal' }, call),
    );
    this.#options = options;
    this.#parts = {
      context,
      objects,
      states,
      finder: new ApplicationFinder(context, objects),
      changes: new Broadcaster(applications, { bufferSize: options.watchBufferSize, logger }),
    };
  }

  /** Stops following the applications. */
  close(): void {
    this.#parts.changes.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** The resource tree of an application, for parts of the server that check the access themselves. */
  treeOf(application: Application, user: User): Promise<ApplicationTree> {
    return this.#parts.states.tree(application, user);
  }

  // Applications

  async list(query: messages.ApplicationQuery, call: ServerCall): Promise<ApplicationList> {
    return listApplications(this.#parts, query, call);
  }

  watch(query: messages.ApplicationQuery, call: ServerCall): AsyncIterable<ApplicationWatchEvent> {
    return watchApplications(this.#parts, query, call);
  }

  get(query: messages.ApplicationQuery, call: ServerCall): Promise<Application> {
    return getApplication(this.#parts, query, call);
  }

  create(request: messages.ApplicationCreateRequest, call: ServerCall): Promise<Application> {
    return createApplication(this.#parts, request, call);
  }

  update(request: messages.ApplicationUpdateRequest, call: ServerCall): Promise<Application> {
    return updateApplication(this.#parts, request, call);
  }

  updateSpec(request: messages.ApplicationUpdateSpecRequest, call: ServerCall): Promise<ApplicationSpec> {
    return updateSpec(this.#parts, request, call);
  }

  patch(request: messages.ApplicationPatchRequest, call: ServerCall): Promise<Application> {
    return patchApplication(this.#parts, request, call);
  }

  delete(
    request: messages.ApplicationDeleteRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationResponse> {
    return deleteApplication(this.#parts, request, call);
  }

  // Operations

  sync(request: messages.ApplicationSyncRequest, call: ServerCall): Promise<Application> {
    return syncApplication(this.#parts, request, this.#options, call);
  }

  rollback(request: messages.ApplicationRollbackRequest, call: ServerCall): Promise<Application> {
    return rollBack(this.#parts, request, call);
  }

  terminateOperation(
    request: messages.OperationTerminateRequest,
    call: ServerCall,
  ): Promise<messages.OperationTerminateResponse> {
    return terminateOperation(this.#parts, request, call);
  }

  getApplicationSyncWindows(
    query: messages.ApplicationSyncWindowsQuery,
    call: ServerCall,
  ): Promise<messages.ApplicationSyncWindowsResponse> {
    return getSyncWindows(this.#parts, query, call);
  }

  // Sources

  getManifests(query: messages.ApplicationManifestQuery, call: ServerCall): Promise<ManifestResponse> {
    return getManifests(this.#parts, query, call);
  }

  getManifestsWithFiles(
    requests: AsyncIterable<messages.ApplicationManifestQueryWithFilesWrapper>,
    call: ServerCall,
  ): Promise<ManifestResponse> {
    return getManifestsWithFiles(this.#parts, requests, call);
  }

  revisionMetadata(query: messages.RevisionMetadataQuery, call: ServerCall): Promise<RevisionMetadata> {
    return getRevisionMetadata(this.#parts, query, call);
  }

  revisionChartDetails(query: messages.RevisionMetadataQuery, call: ServerCall): Promise<ChartDetails> {
    return getRevisionChartDetails(this.#parts, query, call);
  }

  getOciMetadata(query: messages.RevisionMetadataQuery, call: ServerCall): Promise<OCIMetadata> {
    return getOciMetadata(this.#parts, query, call);
  }

  // Resources

  managedResources(
    query: messages.ResourcesQuery,
    call: ServerCall,
  ): Promise<messages.ManagedResourcesResponse> {
    return getManagedResources(this.#parts, query, call);
  }

  serverSideDiff(
    query: messages.ApplicationServerSideDiffQuery,
    call: ServerCall,
  ): Promise<messages.ApplicationServerSideDiffResponse> {
    return diffOnServer(this.#parts, query, call);
  }

  resourceTree(query: messages.ResourcesQuery, call: ServerCall): Promise<ApplicationTree> {
    return getResourceTree(this.#parts, query, call);
  }

  watchResourceTree(query: messages.ResourcesQuery, call: ServerCall): AsyncIterable<ApplicationTree> {
    return watchResourceTree(this.#parts, query, call);
  }

  listResourceEvents(
    query: messages.ApplicationResourceEventsQuery,
    call: ServerCall,
  ): Promise<messages.EventList> {
    return listResourceEvents(this.#parts, query, call);
  }

  getResource(
    request: messages.ApplicationResourceRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationResourceResponse> {
    return getResource(this.#parts, request, call);
  }

  patchResource(
    request: messages.ApplicationResourcePatchRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationResourceResponse> {
    return patchResource(this.#parts, request, call);
  }

  deleteResource(
    request: messages.ApplicationResourceDeleteRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationResponse> {
    return deleteResource(this.#parts, request, call);
  }

  listResourceActions(
    request: messages.ApplicationResourceRequest,
    call: ServerCall,
  ): Promise<messages.ResourceActionsListResponse> {
    return listResourceActions(this.#parts, request, call);
  }

  runResourceAction(
    request: messages.ResourceActionRunRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationResponse> {
    return runResourceAction(this.#parts, request, call);
  }

  runResourceActionV2(
    request: messages.ResourceActionRunRequestV2,
    call: ServerCall,
  ): Promise<messages.ApplicationResponse> {
    return runResourceActionV2(this.#parts, request, call);
  }

  podLogs(query: messages.ApplicationPodLogsQuery, call: ServerCall): AsyncIterable<messages.LogEntry> {
    return podLogs(this.#parts, query, call);
  }

  // Links

  listLinks(request: messages.ListAppLinksRequest, call: ServerCall): Promise<messages.LinksResponse> {
    return listLinks(this.#parts, request, call);
  }

  listResourceLinks(
    request: messages.ApplicationResourceRequest,
    call: ServerCall,
  ): Promise<messages.LinksResponse> {
    return listResourceLinks(this.#parts, request, call);
  }
}
