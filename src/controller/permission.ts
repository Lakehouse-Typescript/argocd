/** What the project of an application lets the controller create. */
import type { AppProject, Cluster } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../kube/types.ts';
import {
  isDestinationPermitted,
  isGroupKindNamePermitted,
  type ProjectClusters,
} from '../project/permissions.ts';

/** Throws PERMISSION_DENIED when a project does not allow an object at its destination. */
export function checkSyncPermission(
  project: AppProject,
  cluster: Cluster,
  projectClusters: ProjectClusters,
  object: KubernetesObject,
  isNamespaced: boolean,
): void {
  const { group, kind } = gvkOf(object);
  const deny = (what: string): never => {
    throw new ArgoError('PERMISSION_DENIED', what);
  };
  const projectName = project.metadata.name ?? '';
  if (!isGroupKindNamePermitted(project, { group, kind }, nameOf(object), isNamespaced))
    deny(`resource ${group}:${kind} is not permitted in project ${projectName}`);
  const namespace = namespaceOf(object);
  if (isNamespaced && !isDestinationPermitted(project, cluster, namespace, projectClusters))
    deny(`namespace ${namespace} is not permitted in project '${projectName}'`);
}
