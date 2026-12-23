/** Lists applications and follows their changes. */
import type { Application, ApplicationList, ApplicationWatchEvent } from '../../api/types.ts';
import { projectOf, qualifiedName } from '../../application/index.ts';
import { compareStrings } from '../../json/index.ts';
import { parseSelector, type Selector } from '../../kube/selector.ts';
import { labelsOf } from '../../kube/types.ts';
import { filterByNames, filterByProjects, filterByRepo } from '../../project/index.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { wrapCause } from '../../settings/index.ts';
import { versionOf } from './broadcaster.ts';
import type { Parts } from './context.ts';

/** The projects of a query. Older clients send them in another field. */
export const projectsOf = ({ project, projects = [] }: messages.ApplicationQuery): readonly string[] =>
  project ?? projects;

/** Reads a selector for labels. `context` says in the error what it is for. */
export function selectorFrom(text: string, context: string): Selector {
  try {
    return parseSelector(text);
  } catch (error) {
    throw wrapCause(context, error);
  }
}

/** The applications that the user may see and that fit all filters. */
export function listApplications(
  { context, finder, changes }: Parts,
  query: messages.ApplicationQuery,
  call: ServerCall,
): ApplicationList {
  const { name = '', names = [], repo = '', appNamespace = '' } = query;
  const selector = selectorFrom(query.selector ?? '', 'error parsing the selector');
  const selected = [...context.applications.values()].filter(
    (application) =>
      (appNamespace === '' || application.metadata.namespace === appNamespace) &&
      (name === '' || application.metadata.name === name) &&
      selector.matches(labelsOf(application)),
  );
  const found = filterByNames(filterByRepo(filterByProjects(selected, projectsOf(query)), repo), names);
  const items = found
    .filter(({ metadata: { namespace = '' } }) => finder.isEnabled(namespace))
    .filter((application) => finder.allows(call, 'get', application))
    .sort(
      ({ metadata: a }, { metadata: b }) =>
        compareStrings(a.name ?? '', b.name ?? '') || compareStrings(a.namespace ?? '', b.namespace ?? ''),
    );
  return { metadata: { resourceVersion: changes.resourceVersion }, items };
}

/**
 * Yields the changes of the applications that the user may see. Before that come all applications there are, unless the
 * client already knows them up to a version. Somebody who waits for one application gets it in every case.
 */
export async function* watchApplications(
  { context, finder, states, changes }: Parts,
  query: messages.ApplicationQuery,
  call: ServerCall,
): AsyncGenerator<ApplicationWatchEvent, void, undefined> {
  const { name = '', names = [], resourceVersion = '' } = query;
  const selector = selectorFrom(query.selector ?? '', 'error parsing labels with selectors');
  const namespace = finder.namespaceOf(query.appNamespace);
  const projects = new Set(projectsOf(query));
  const minVersion = versionOf(resourceVersion);

  const isWanted = (application: Application, isDeleted: boolean): boolean => {
    const { metadata } = application;
    const version = metadata.resourceVersion ?? '';
    // A deleted object has the version of its last change, which may be long ago.
    const isOld = !isDeleted && /^\d+$/.test(version) && versionOf(version) < minVersion;
    return (
      !isOld &&
      (projects.size === 0 || projects.has(projectOf(application))) &&
      filterByNames([application], names).length > 0 &&
      (name === '' || (metadata.name === name && metadata.namespace === namespace)) &&
      selector.matches(labelsOf(application)) &&
      finder.isEnabled(metadata.namespace ?? '') &&
      finder.allows(call, 'get', application)
    );
  };

  // Nothing can happen between the subscription and the list, as both are in the same turn.
  const subscription = changes.subscribe();
  try {
    const isListed = resourceVersion === '' || name !== '';
    const known = isListed ? [...context.applications.values()] : [];
    known.sort((a, b) => compareStrings(qualifiedName(a), qualifiedName(b)));
    for (const application of known)
      if (isWanted(application, false))
        yield { type: 'ADDED', application: await states.withHealth(application) };
    for await (const { type, object } of subscription.events(call.signal))
      if (isWanted(object, type === 'DELETED')) yield { type, application: await states.withHealth(object) };
  } finally {
    subscription.close();
  }
}
