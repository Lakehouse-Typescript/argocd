/** `argocd app resources`, `get-resource`, `patch-resource` and `delete-resource`. */
import type { ResourceDiff, ResourceNode } from '../../../api/types.ts';
import { ArgoError } from '../../../errors.ts';
import {
  type GroupVersionKind,
  gvkOf,
  type KubernetesObject,
  nameOf,
  namespaceOf,
} from '../../../kube/types.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { type AppName, appNameOf, appService } from './common.ts';
import { objectsOf } from './objects.ts';
import { healthColumns, ResourceTree } from './tree.ts';

/** `argocd app resources` */
export const resourcesCommand = command({
  use: 'resources APPNAME',
  short: 'List resources of application',
  example: `  # List first-level resources of application
  argocd app resources my-app --refresh
  
  # List only the orphaned resources of application
  argocd app resources my-app --orphaned
  
  # Shows resource hierarchy with parent-child relationships
  argocd app resources my-app --output tree
  
  # Shows resource hierarchy with parent-child relationships including information about age, health and reason
  argocd app resources my-app --output tree=detailed`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    orphaned: bool({ usage: 'Lists only orphaned resources' }),
    output: text({
      usage: `Output format. One of: tree|tree=detailed.
  tree: Shows resource hierarchy with parent-child relationships
  tree=detailed: Same as tree, but includes AGE, HEALTH, and REASON columns`,
    }),
    project: text({
      usage: `The name of the application's project - specifying this allows the command to report "not found" instead of "permission denied" if the app does not exist`,
    }),
  },
  run: async (cli, args, flags) => {
    const { name, appNamespace } = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const query = { applicationName: name, appNamespace, project: flags.project };
    const tree = await appService(client).resourceTree(query, { signal: cli.signal });
    const isAll = !cli.isSet('orphaned');
    const owned = isAll || !flags.orphaned ? (tree.nodes ?? []) : [];
    const orphaned = isAll || flags.orphaned ? (tree.orphanedNodes ?? []) : [];
    const isTree = flags.output === 'tree' || flags.output === 'tree=detailed';
    const isDetailed = flags.output === 'tree=detailed';
    const rowsOf = (nodes: readonly ResourceNode[], isOrphaned: string): string[] => {
      const format = (node: ResourceNode, prefix = ''): string => {
        const { group = '', kind = '', namespace = '', name: resource = '' } = node;
        const { age, health, reason } = healthColumns(node);
        const row = `${prefix}${group}\t${kind}\t${namespace}\t${resource}\t${isOrphaned}`;
        return isDetailed ? `${row}\t${age}\t${health}\t${reason}` : row;
      };
      return isTree ? new ResourceTree(nodes).lines(format) : nodes.map((node) => format(node));
    };
    const shown = isTree ? owned : owned.filter(({ parentRefs = [] }) => parentRefs.length === 0);
    cli.printTable([
      `GROUP\tKIND\tNAMESPACE\tNAME\tORPHANED${isDetailed ? '\tAGE\tHEALTH\tREASON' : ''}`,
      ...rowsOf(shown, 'No'),
      ...rowsOf(orphaned, 'Yes'),
    ]);
  },
});

/** Which resources a command is for. */
export interface ResourceFilter {
  readonly group: string;
  readonly kind: string;
  readonly namespace: string;
  readonly 'resource-name': string;
}

/** Finds the live objects that match. Throws when there is none, or more than one without `isAll`. */
export function findObjects(
  cli: Cli,
  resources: readonly ResourceDiff[],
  filter: ResourceFilter,
  isAll: boolean,
): KubernetesObject[] {
  const { group, kind, namespace, 'resource-name': name } = filter;
  const found = objectsOf(resources.map(({ liveState }) => liveState)).filter((object) => {
    const type = gvkOf(object);
    return (
      (!cli.isSet('group') || group === type.group) &&
      (namespace === '' || namespace === namespaceOf(object)) &&
      (name === '' || name === nameOf(object)) &&
      (kind === '' || kind === type.kind)
    );
  });
  if (found.length === 0) throw new ArgoError('NOT_FOUND', 'no matching resource found');
  if (found.length > 1 && !isAll)
    throw new ArgoError(
      'INVALID_ARGUMENT',
      'multiple resources match inputs, use the --all flag to patch multiple resources',
    );
  return found;
}

/** Gets the resources that belong to an application. */
export async function managedResources(cli: Cli, client: ApiClient, app: AppName): Promise<ResourceDiff[]> {
  const query = { applicationName: app.name, appNamespace: app.appNamespace };
  const { items = [] } = await appService(client).managedResources(query, { signal: cli.signal });
  return items;
}

/** How requests name a resource of an application. */
export interface ResourceRequest extends AppName, GroupVersionKind {
  readonly namespace: string;
  readonly resourceName: string;
}

/** The request for an object. */
export const requestFor = (app: AppName, object: KubernetesObject): ResourceRequest => ({
  ...app,
  ...gvkOf(object),
  namespace: namespaceOf(object),
  resourceName: nameOf(object),
});

/** `argocd app patch-resource` */
export const patchResourceCommand = command({
  use: 'patch-resource APPNAME',
  short: 'Patch resource in an application',
  flags: {
    all: bool({ usage: 'Indicates whether to patch multiple matching of resources' }),
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    group: text({ usage: 'Group' }),
    kind: text({ usage: 'Kind', isRequired: true }),
    namespace: text({ usage: 'Namespace' }),
    patch: text({ usage: 'Patch', isRequired: true }),
    'patch-type': text({
      usage:
        "Which Patching strategy to use: 'application/json-patch+json', 'application/merge-patch+json', or 'application/strategic-merge-patch+json'. Defaults to 'application/merge-patch+json'",
      default: 'application/merge-patch+json',
    }),
    project: text({
      usage: `The name of the application's project - specifying this allows the command to report "not found" instead of "permission denied" if the app does not exist`,
    }),
    'resource-name': text({ usage: 'Name of resource' }),
  },
  run: async (cli, args, flags) => {
    const app = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const objects = findObjects(cli, await managedResources(cli, client, app), flags, flags.all);
    const { patch, 'patch-type': patchType, project } = flags;
    for (const object of objects) {
      const request = { ...requestFor(app, object), patch, patchType, project };
      await appService(client).patchResource(request, { signal: cli.signal });
      cli.log.info(`Resource '${nameOf(object)}' patched`);
    }
  },
});

/** `argocd app delete-resource` */
export const deleteResourceCommand = command({
  use: 'delete-resource APPNAME',
  short: 'Delete resource in an application',
  flags: {
    all: bool({ usage: 'Indicates whether to patch multiple matching of resources' }),
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    force: bool({ usage: 'Indicates whether to force delete the resource' }),
    group: text({ usage: 'Group' }),
    kind: text({ usage: 'Kind', isRequired: true }),
    namespace: text({ usage: 'Namespace' }),
    orphan: bool({ usage: 'Indicates whether to orphan the dependents of the deleted resource' }),
    project: text({
      usage: `The name of the application's project - specifying this allows the command to report "not found" instead of "permission denied" if the app does not exist`,
    }),
    'resource-name': text({ usage: 'Name of resource' }),
  },
  run: async (cli, args, flags) => {
    const app = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const objects = findObjects(cli, await managedResources(cli, client, app), flags, flags.all);
    const { force, orphan, project } = flags;
    for (const object of objects) {
      const request = requestFor(app, object);
      const title = `${request.group}/${request.kind} ${request.namespace}/${request.resourceName}`;
      if (!(await cli.confirm(`Are you sure you want to delete ${title} ? [y/n]`))) {
        cli.printLine(`The command to delete ${title} was cancelled.`);
        continue;
      }
      await appService(client).deleteResource({ ...request, force, orphan, project }, { signal: cli.signal });
      cli.log.info(`Resource '${request.resourceName}' deleted`);
    }
  },
});
