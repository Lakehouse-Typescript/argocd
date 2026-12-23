/** Starts and stops syncs. */
import type {
  Application,
  ApplicationSource,
  AppProject,
  InlineSyncWindow,
  Operation,
} from '../../api/types.ts';
import { requestOperation } from '../../application/client.ts';
import {
  hasMultipleSources,
  hasOption,
  isChartSource,
  qualifiedName,
  sameSource,
  sourceOf,
  sourcesOf,
} from '../../application/index.ts';
import { sleep } from '../../async.ts';
import { usernameOf } from '../../auth/index.ts';
import { isAutoSyncEnabled } from '../../controller/auto-sync.ts';
import { errorMessage, isArgoError } from '../../errors.ts';
import { isCommitSha } from '../../git/revision.ts';
import { hasIntegrityCriteria } from '../../git/source-integrity.ts';
import { activeWindows, canSync, effectiveSourceIntegrity, matchingWindows } from '../../project/index.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { causeText, StatusError } from '../../settings/index.ts';
import { type Parts, step } from './context.ts';
import type { ApplicationReference } from './finder.ts';
import { revisionsByIndex } from './manifests.ts';
import { recordForApplication } from './user-events.ts';

const failedPrecondition = (message: string): StatusError => new StatusError('FailedPrecondition', message);

function checkSyncWindows({ context }: Parts, application: Application, project: AppProject): void {
  let isAllowed: boolean;
  try {
    const windows = matchingWindows(project.spec.syncWindows, application);
    const now = new Date(context.now());
    isAllowed = canSync(windows, { isManual: true, now, logger: context.logger });
  } catch (error) {
    const message = `cannot sync: invalid sync window: ${causeText(error)}`;
    throw new StatusError('PermissionDenied', message, { cause: error });
  }
  if (!isAllowed) throw new StatusError('PermissionDenied', 'cannot sync: blocked by sync window');
}

/** Options of {@link syncApplication} that the server is started with. */
export interface SyncSettings {
  /** Whether users may sync with the option `Replace=true`. */
  readonly isReplaceAllowed: boolean;
}

/** Has the controller sync an application, to the revisions in its spec or to others. */
export async function syncApplication(
  parts: Parts,
  request: messages.ApplicationSyncRequest,
  { isReplaceAllowed }: SyncSettings,
  call: ServerCall,
): Promise<Application> {
  const { finder, context } = parts;
  const { manifests, dryRun = false, prune = false, strategy, infos, resources = [] } = request;
  const { application, project } = await finder.stored(call, 'get', request);
  const { spec, metadata } = application;
  checkSyncWindows(parts, application, project);
  finder.require(call, 'sync', application);
  if (manifests !== undefined) {
    finder.require(call, 'override', application);
    if (isAutoSyncEnabled(application) && !dryRun)
      throw failedPrecondition(
        'cannot use local sync when Automatic Sync Policy is enabled unless for dry run',
      );
  }
  if (metadata.deletionTimestamp) throw failedPrecondition('application is deleting');

  const revisions = await resolveRevisions(parts, application, request, call);
  const { syncPolicy } = spec;
  const retry = request.retryStrategy ?? syncPolicy?.retry;
  const syncOptions = request.syncOptions ? (request.syncOptions.items ?? []) : syncPolicy?.syncOptions;
  if (hasOption(syncOptions, 'Replace=true') && !isReplaceAllowed)
    throw failedPrecondition(
      'sync with replace was disabled on the API Server level via the server configuration',
    );
  const integrity = effectiveSourceIntegrity(project, context.logger);
  if (manifests !== undefined && hasIntegrityCriteria(integrity, sourcesOf(spec)))
    throw failedPrecondition('Cannot use local manifests when source integrity is enforced');

  const isMultiSource = hasMultipleSources(spec);
  const resolved = revisions.map(({ revision }) => revision);
  const operation: Operation = {
    sync: {
      ...(isMultiSource ? { revisions: resolved } : { source: sourceOf(spec), revision: resolved[0] ?? '' }),
      ...(spec.sources && { sources: spec.sources }),
      prune,
      dryRun,
      ...(syncOptions && { syncOptions }),
      ...(strategy && { syncStrategy: strategy }),
      resources,
      ...(manifests && { manifests }),
    },
    initiatedBy: { username: usernameOf(call.claims) },
    ...(infos && { info: infos }),
    ...(retry && { retry }),
  };
  const kind = resources.length > 0 ? 'partial sync' : 'sync';
  const target =
    manifests === undefined ? `to ${revisions.map(({ display }) => display).join(',')}` : 'locally';
  return start(parts, request, operation, `initiated ${kind} ${target}`, call);
}

/** Gives the controller an operation, unless it is still busy with another one. */
async function start(
  { context, finder, objects }: Parts,
  { name = '', appNamespace }: ApplicationReference,
  operation: Operation,
  event: string,
  call: ServerCall,
): Promise<Application> {
  const namespace = finder.namespaceOf(appNamespace);
  const application = await step('error setting app operation', async () => {
    try {
      return await requestOperation(objects, { namespace, name }, operation, call.signal);
    } catch (error) {
      if (!isArgoError(error, 'FAILED_PRECONDITION')) throw error;
      throw new StatusError('FailedPrecondition', error.message, { cause: error });
    }
  });
  context.applications.writeBack(application);
  await recordForApplication(context, application, 'OperationStarted', event, call);
  return application;
}

/** The revision to sync a source to, and how users like to see it. */
interface ResolvedRevision {
  readonly revision: string;
  readonly display: string;
}

/** Finds the revision for each source. Whoever wants others than those in the spec may need more permissions. */
async function resolveRevisions(
  parts: Parts,
  application: Application,
  request: messages.ApplicationSyncRequest,
  call: ServerCall,
): Promise<ResolvedRevision[]> {
  const { context, finder } = parts;
  const { spec } = application;
  const isMultiSource = hasMultipleSources(spec);
  const wanted = isMultiSource
    ? revisionsByIndex(request, sourcesOf(spec).length)
    : new Map([[0, request.revision ?? '']]);
  const checkRevision = (source: ApplicationSource, revision: string): void => {
    const { repoURL, targetRevision = '' } = source;
    if (revision === '' || revision === (targetRevision || 'HEAD')) return;
    if (context.settings.isOverridePrivilegeRequiredForRevisionSync())
      finder.require(call, 'override', application);
    if (!isAutoSyncEnabled(application) || request.dryRun) return;
    const what = isMultiSource ? `source ${repoURL} to` : 'to';
    throw failedPrecondition(`Cannot sync ${what} ${revision}: auto-sync currently set to ${targetRevision}`);
  };
  const resolved: ResolvedRevision[] = [];
  for (const [index, source] of (isMultiSource ? sourcesOf(spec) : [sourceOf(spec)]).entries()) {
    const revision = wanted.get(index) ?? '';
    checkRevision(source, revision);
    if (request.manifests !== undefined) {
      resolved.push({ revision: '', display: '' });
      continue;
    }
    const ambiguous = revision || (source.targetRevision ?? '');
    const sourceIndex = isMultiSource ? index : -1;
    try {
      resolved.push(await resolveRevision(parts, application, source, ambiguous, sourceIndex, call));
    } catch (error) {
      throw new StatusError('FailedPrecondition', errorMessage(error), { cause: error });
    }
  }
  return resolved;
}

async function resolveRevision(
  { context: { database, repoService } }: Parts,
  application: Application,
  source: ApplicationSource,
  ambiguousRevision: string,
  sourceIndex: number,
  { signal }: ServerCall,
): Promise<ResolvedRevision> {
  const repo = await step('error getting repository by URL', () =>
    database.getRepository(source.repoURL, application.spec.project ?? ''),
  );
  if (!isChartSource(source) && isCommitSha(ambiguousRevision))
    return { revision: ambiguousRevision, display: ambiguousRevision };
  // Users expect the newest commit, not the one in the cache.
  const request = { repo, app: application, ambiguousRevision, sourceIndex, noRevisionCache: true };
  const response = await step('error resolving repo revision', () =>
    repoService.resolveRevision(request, { signal }),
  );
  return { revision: response.revision ?? '', display: response.ambiguousRevision ?? '' };
}

/** Syncs an application to what was deployed under an ID of its history. */
export async function rollBack(
  parts: Parts,
  request: messages.ApplicationRollbackRequest,
  call: ServerCall,
): Promise<Application> {
  const { context, finder } = parts;
  const { id = 0, dryRun = false, prune = false } = request;
  const action = context.settings.isRbacRollbackEnforced() ? 'rollback' : 'sync';
  const { application } = await finder.stored(call, action, request);
  const { metadata, spec, status } = application;
  if (metadata.deletionTimestamp) throw failedPrecondition('application is deleting');
  if (isAutoSyncEnabled(application))
    throw failedPrecondition('rollback cannot be initiated when auto-sync is enabled');
  const entry = status?.history?.find((one) => (one.id ?? 0) === id);
  if (entry === undefined) {
    const message = `application ${qualifiedName(application)} does not have deployment with id ${id}`;
    throw new StatusError('InvalidArgument', message);
  }
  const { source = { repoURL: '' }, sources = [], revision = '', revisions } = entry;
  if (sameSource(source, { repoURL: '' }) && sources.length === 0)
    throw failedPrecondition(
      'cannot rollback to revision deployed with Argo CD v0.11 or lower. sync to revision instead.',
    );
  const { syncOptions } = spec.syncPolicy ?? {};
  const operation: Operation = {
    sync: {
      revision,
      ...(revisions && { revisions }),
      dryRun,
      prune,
      ...(syncOptions && { syncOptions }),
      syncStrategy: { apply: {} },
      source,
      ...(sources.length > 0 && { sources }),
    },
    initiatedBy: { username: usernameOf(call.claims) },
  };
  return start(parts, request, operation, `initiated rollback to ${id}`, call);
}

const MAX_CONFLICTS = 10;
const CONFLICT_DELAY = 100;

/** Has the controller stop what it is doing with an application. */
export async function terminateOperation(
  parts: Parts,
  request: messages.OperationTerminateRequest,
  call: ServerCall,
): Promise<messages.OperationTerminateResponse> {
  const { context, finder, objects } = parts;
  const { signal } = call;
  let { application } = await finder.stored(call, 'sync', request);
  const { name = '', namespace = '' } = application.metadata;
  for (let attempt = 0; attempt < MAX_CONFLICTS; attempt++) {
    const { operation, status } = application;
    if (!operation || !status?.operationState) {
      const message = 'Unable to terminate operation. No operation is in progress';
      throw new StatusError('InvalidArgument', message);
    }
    const operationState = { ...status.operationState, phase: 'Terminating' as const };
    const terminating = { ...application, status: { ...status, operationState } };
    try {
      const updated = await objects.update(terminating, signal);
      await parts.changes.untilKnown(updated, signal);
      const event = 'terminated running operation';
      await recordForApplication(context, terminating, 'ResourceUpdated', event, call);
      return {};
    } catch (error) {
      if (!isArgoError(error, 'CONFLICT'))
        return step('error updating application', () => {
          throw error;
        });
    }
    context.logger.warn(
      `failed to set operation for app "${name}" due to update conflict. retrying again...`,
    );
    await sleep(CONFLICT_DELAY, signal);
    application = await step('error getting application by name', () => objects.get(namespace, name, signal));
  }
  throw new StatusError('Internal', 'Failed to terminate app. Too many conflicts');
}

/** The windows of the project that apply to an application, and whether they allow a sync now. */
export async function getSyncWindows(
  { context, finder }: Parts,
  query: messages.ApplicationSyncWindowsQuery,
  call: ServerCall,
): Promise<messages.ApplicationSyncWindowsResponse> {
  const { application, project } = await finder.stored(call, 'get', query);
  const windows = matchingWindows(project.spec.syncWindows, application);
  return step('invalid sync windows', () => {
    const options = { now: new Date(context.now()), logger: context.logger };
    const isAllowed = canSync(windows, { isManual: true, ...options });
    const active = activeWindows(windows, { at: options.now, ...options });
    return {
      ...(active.length > 0 && { activeWindows: active.map(toMessage) }),
      ...(windows.length > 0 && { assignedWindows: windows.map(toMessage) }),
      canSync: isAllowed,
    };
  });
}

const toMessage = ({
  kind = '',
  schedule = '',
  duration = '',
  manualSync = false,
}: InlineSyncWindow): messages.ApplicationSyncWindow => ({
  kind,
  schedule,
  duration,
  manualSync,
});
