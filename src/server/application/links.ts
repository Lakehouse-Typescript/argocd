/** Links to other systems for applications and their resources. */
import type { Application, AppProject, Cluster } from '../../api/types.ts';
import { evaluateDeepLinks, type LinkSubjects } from '../../deeplinks/index.ts';
import { errorMessage } from '../../errors.ts';
import { nameOf } from '../../kube/types.ts';
import { isDestinationPermitted } from '../../project/index.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { findSubject } from './actions.ts';
import { invalid, type Parts, step } from './context.ts';
import { withHiddenValues } from './manifests.ts';

/** The cluster of an application, if there is one. It is an error when the project does not allow it. */
async function permittedCluster(
  { context: { database, logger } }: Parts,
  { metadata, spec: { destination } }: Application,
  project: AppProject,
): Promise<Cluster | undefined> {
  let cluster: Cluster;
  try {
    cluster = await database.getDestinationCluster(destination);
  } catch (error) {
    const fields = { application: metadata.name, 'app-namespace': metadata.namespace, destination };
    logger.warn(`cannot validate cluster, error=${errorMessage(error)}`, fields);
    return undefined;
  }
  const isPermitted = isDestinationPermitted(project, cluster, destination.namespace ?? '', (name) =>
    database.getProjectClusters(name),
  );
  if (!isPermitted) throw invalid('error getting destination cluster');
  return cluster;
}

async function linksFor(
  { context: { logger, settings } }: Parts,
  type: 'application' | 'resource',
  name: string,
  subjects: LinkSubjects,
): Promise<messages.LinksResponse> {
  const links = await step('failed to read application deep links from configmap', () =>
    settings.getDeepLinks(type),
  );
  const { response, errors } = evaluateDeepLinks(links, name, subjects);
  if (errors.length > 0) logger.error(`errors while evaluating ${type} deep links, ${errors.join(', ')}`);
  return response;
}

/** The links of an application. */
export async function listLinks(
  parts: Parts,
  { name, namespace, project: projectName }: messages.ListAppLinksRequest,
  call: ServerCall,
): Promise<messages.LinksResponse> {
  const reference = { name, appNamespace: namespace, project: projectName };
  const { application, project } = await parts.finder.stored(call, 'get', reference);
  const cluster = await permittedCluster(parts, application, project);
  let managedByUrl = '';
  try {
    managedByUrl = parts.context.settings.getSettings().url ?? '';
  } catch (error) {
    parts.context.logger.warn(`Failed to get settings: ${errorMessage(error)}`);
  }
  const subjects = { application, cluster, managedByUrl };
  return linksFor(parts, 'application', nameOf(application), subjects);
}

/** The links of a resource of an application. */
export async function listResourceLinks(
  parts: Parts,
  request: messages.ApplicationResourceRequest,
  call: ServerCall,
): Promise<messages.LinksResponse> {
  const subject = await findSubject(parts, 'get', request, call);
  const { application } = subject;
  const resource = await withHiddenValues(subject.object, parts.context);
  const project = parts.finder.projectOf(application);
  const cluster = await permittedCluster(parts, application, project);
  const subjects = { resource, application, cluster, ...(cluster && { project }) };
  return linksFor(parts, 'resource', nameOf(resource), subjects);
}
