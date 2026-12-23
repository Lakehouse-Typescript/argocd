/** Reads one application, after a comparison with the live state if the client wants that. */
import type { Application, AppProject } from '../../api/types.ts';
import { REFRESH_ANNOTATION, sourceOf } from '../../application/index.ts';
import { annotationsOf } from '../../kube/types.ts';
import type { messages } from '../../rpc/index.ts';
import { causeText, StatusError } from '../../settings/index.ts';
import { requestRefresh } from '../../webhook/index.ts';
import { versionOf } from './broadcaster.ts';
import { invalid, type Parts, step, type User } from './context.ts';
import { projectsOf } from './list.ts';
import { requestSettings } from './manifests.ts';

/**
 * Answers `Get`. It asks Kubernetes: clients often get an application right after they have seen a change of it, and
 * must not get an older version then.
 */
export async function getApplication(
  parts: Parts,
  query: messages.ApplicationQuery,
  call: User,
): Promise<Application> {
  const { finder, states } = parts;
  const { name = '', appNamespace, refresh, resourceVersion } = query;
  const projects = projectsOf(query);
  if (projects.length > 1)
    throw new StatusError(
      'InvalidArgument',
      'multiple projects specified - the get endpoint accepts either zero or one project',
    );
  const reference = { name, appNamespace, project: projects[0] };
  const { application, project } = await finder.stored(call, 'get', reference, resourceVersion);
  if (refresh === undefined) return states.withHealth(application);
  return refreshApplication(parts, application, project, refresh === 'hard', call);
}

/** Has the controller compare an application again and waits for the result. */
async function refreshApplication(
  parts: Parts,
  { metadata: { name = '', namespace = '' } }: Application,
  project: AppProject,
  isHard: boolean,
  call: User,
): Promise<Application> {
  const { objects, changes, states, context } = parts;
  // The controller may be faster than the answer to the request.
  const subscription = changes.subscribe(
    ({ object: { metadata } }) => metadata.name === name && metadata.namespace === namespace,
  );
  try {
    const requested = await step('error refreshing the app', () =>
      requestRefresh(objects, { namespace, name }, { hard: isHard, hydrate: true }),
    );
    if (isHard) {
      try {
        await reloadDetails(parts, requested, project, call);
      } catch (error) {
        context.logger.warn(`Failed to force refresh application details: ${causeText(error)}`);
      }
    }
    const minVersion = versionOf(requested.metadata.resourceVersion);
    for await (const { object } of subscription.events(call.signal)) {
      const isNew = versionOf(object.metadata.resourceVersion) > minVersion;
      if (isNew && !Object.hasOwn(annotationsOf(object), REFRESH_ANNOTATION))
        return states.withHealth(object);
    }
  } finally {
    subscription.close();
  }
  throw invalid('application refresh deadline exceeded');
}

/** Replaces what the repo server remembers about the source of an application. */
async function reloadDetails(
  { context }: Parts,
  { metadata, spec }: Application,
  project: AppProject,
  { signal }: User,
): Promise<void> {
  const { database, repoService, settings } = context;
  const { helmRepos, helmOptions, enabledSourceTypes } = await requestSettings(context, project);
  const source = sourceOf(spec);
  const repo = await step('error getting repository', () =>
    database.getRepository(source.repoURL, project.metadata.name ?? ''),
  );
  const query = {
    repo,
    source,
    appName: metadata.name ?? '',
    kustomizeOptions: settings.getKustomizeSettings(),
    repos: helmRepos,
    noCache: true,
    trackingMethod: settings.getTrackingMethod(),
    enabledSourceTypes,
    helmOptions,
  };
  await repoService.getAppDetails(query, { signal });
}
