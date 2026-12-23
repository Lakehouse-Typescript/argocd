/** The tree of an application's resources with everything they own, and the objects next to them that nobody owns. */
import type {
  Application,
  ApplicationCondition,
  ApplicationSummary,
  ApplicationTree,
  AppProject,
  Cluster,
  ResourceDiff,
  ResourceNode,
} from '../api/types.ts';
import { matchGlob } from '../glob/index.ts';
import { compareStrings, parseJson, withoutEmpty } from '../json/index.ts';
import { annotationsOf, gvkOf, keyText, type ResourceKey } from '../kube/types.ts';
import {
  isGroupKindNamePermitted,
  isResourcePermitted,
  type ProjectClusters,
} from '../project/permissions.ts';
import type { LiveCluster } from './ports.ts';

/** Start of the names of annotations with links that the UI shows for an application. */
export const LINK_ANNOTATION_PREFIX = 'link.argocd.argoproj.io/';

/** What {@link resourceTree} needs to know. */
export interface ResourceTreeQuery {
  application: Application;
  project: AppProject;
  cluster: Cluster;
  live: LiveCluster;
  resources: readonly ResourceDiff[];
  projectClusters: ProjectClusters;
  /** True for the instance name of an application that exists. */
  isApplication: (instanceName: string) => boolean;
  /** Labels of nodes that users may see. */
  nodeLabels: readonly string[];
}

/** Builds the tree. The condition warns about resources without owner, if the project asks for that. */
export function resourceTree(query: ResourceTreeQuery): {
  tree: Required<Pick<ApplicationTree, 'nodes' | 'orphanedNodes' | 'hosts'>>;
  conditions: ApplicationCondition[];
} {
  const { application, project, cluster, live, resources, projectClusters, isApplication } = query;
  const isPermitted = ({ group = '', kind = '', name = '', namespace = '' }: ResourceNode): boolean =>
    isResourcePermitted(project, { group, kind, name, namespace }, cluster, projectClusters);

  const isMissing = ({ liveState }: ResourceDiff): boolean => !liveState || liveState === 'null';
  const nodes: ResourceNode[] = resources.filter(isMissing).map(missingNode);
  live.iterateHierarchy(resources.filter((resource) => !isMissing(resource)).map(keyOf), (node) => {
    const isVisible = isPermitted(node);
    if (isVisible) nodes.push(node);
    return isVisible;
  });

  const orphanedNodes: ResourceNode[] = [];
  live.iterateHierarchy(orphanedKeys(query), (node, instanceName) => {
    const belongsToAnother = instanceName !== '' && isApplication(instanceName);
    const isVisible = !belongsToAnother && isPermitted(node);
    if (isVisible) orphanedNodes.push(node);
    return isVisible;
  });
  orphanedNodes.sort((a, b) => compareStrings(sortKey(a), sortKey(b)));

  const pods = nodes
    .filter(({ group, kind }) => !group && kind === 'Pod')
    .map((node) => keyText(keyOf(node)));
  const { namespace = '' } = application.spec.destination;
  return {
    tree: { nodes, orphanedNodes, hosts: live.getHosts(new Set(pods), query.nodeLabels) },
    conditions:
      orphanedNodes.length > 0 && project.spec.orphanedResources?.warn && namespace
        ? [
            {
              type: 'OrphanedResourceWarning',
              message: `Application has ${orphanedNodes.length} orphaned resources`,
            },
          ]
        : [],
  };
}

const keyOf = ({ group = '', kind = '', namespace = '', name = '' }: Partial<ResourceKey>): ResourceKey => ({
  group,
  kind,
  namespace,
  name,
});

/** Stands for a resource that is wanted but does not exist. */
const missingNode = ({ group, kind, namespace, name, targetState }: ResourceDiff): ResourceNode => ({
  ...withoutEmpty<ResourceNode>({
    group,
    version: gvkOf(targetState ? parseJson(targetState) : undefined).version,
    kind,
    namespace,
    name,
  }),
  health: { status: 'Missing' },
});

/** Objects without owner in the namespace of the application that it does not manage. */
function orphanedKeys({ application, project, live, resources }: ResourceTreeQuery): ResourceKey[] {
  const settings = project.spec.orphanedResources;
  const { namespace } = application.spec.destination;
  if (!settings || !namespace) return [];
  const managed = new Set(resources.map((resource) => keyText(keyOf(resource))));
  return [...live.getNamespaceTopLevelResources(namespace).values()]
    .map(keyOf)
    .filter(
      (key) =>
        !managed.has(keyText(key)) &&
        isGroupKindNamePermitted(project, key, key.name, true) &&
        !isCreatedByKubernetes(key) &&
        !(settings.ignore ?? []).some(
          ({ group = '', kind, name }) =>
            matchGlob(group, key.group) &&
            (!kind || matchGlob(kind, key.kind)) &&
            (!name || matchGlob(name, key.name)),
        ),
    );
}

/** True for objects that every namespace has. */
const isCreatedByKubernetes = ({ group, kind, namespace, name }: ResourceKey): boolean =>
  group === '' &&
  ((kind === 'Service' && namespace === 'default' && name === 'kubernetes') ||
    (kind === 'ServiceAccount' && name === 'default') ||
    (kind === 'ConfigMap' && name === 'kube-root-ca.crt'));

const sortKey = ({
  group = '',
  version = '',
  kind = '',
  namespace = '',
  name = '',
  uid = '',
}: ResourceNode) =>
  `Group:${group},Version:${version},Kind:${kind},Namespace:${namespace},Name:${name},UID:${uid},`;

/** The links and images of a tree, for the status of the application. */
export function treeSummary({ nodes = [] }: ApplicationTree, application: Application): ApplicationSummary {
  const links = Object.entries(annotationsOf(application))
    .filter(([name]) => name.startsWith(LINK_ANNOTATION_PREFIX))
    .map(([, url]) => url);
  const urls = nodes.flatMap(({ networkingInfo }) => networkingInfo?.externalURLs ?? []);
  const sorted = (texts: readonly string[]): string[] => [...new Set(texts)].sort(compareStrings);
  return withoutEmpty<ApplicationSummary>({
    externalURLs: sorted([...urls, ...links]),
    images: sorted(nodes.flatMap(({ images = [] }) => images)),
    isAppOfApps: nodes.some(({ group, kind }) => group === 'argoproj.io' && kind === 'Application'),
  });
}
