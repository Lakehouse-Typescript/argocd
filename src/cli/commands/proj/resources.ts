/** `argocd proj allow-…-resource` and `deny-…-resource`: which kinds of resources a project may have. */
import type { AppProjectSpec } from '../../../api/types.ts';
import { takeArguments } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { command } from '../../parser/command.ts';
import { text } from '../../parser/flags.ts';
import { changeSpec } from './common.ts';
import { sameResource } from './lists.ts';

interface Change {
  readonly project: string;
  readonly group: string;
  readonly kind: string;
  /** Pattern for names; only for resources of the cluster. */
  readonly name?: string;
  readonly isAllowed: boolean;
  /** Which of the two lists to change: `allow`, `white`, or anything else for the other one. */
  readonly list: string;
}

/** Allowing a resource adds it to the list of allowed ones, or takes it out of the list of denied ones. */
async function changeResources(cli: Cli, change: Change): Promise<void> {
  const { project, group, kind, name, isAllowed, list } = change;
  const isAllowList = list === 'allow' || list === 'white';
  const isAdded = isAllowed === isAllowList;
  const isOfCluster = name !== undefined;
  const field: keyof AppProjectSpec = `${isOfCluster ? 'cluster' : 'namespace'}Resource${isAllowList ? 'Whitelist' : 'Blacklist'}`;
  await changeSpec(cli, project, (spec) => {
    const items = spec[field] ?? [];
    const index = items.findIndex(sameResource({ group, kind, name: name ?? '' }));
    if (isAdded === index >= 0) return false;
    const item = { group, kind, ...(isOfCluster && { name }) };
    spec[field] = isAdded ? [...items, item] : items.toSpliced(index, 1);
    const what = isOfCluster
      ? `Group '${group}', kind '${kind}', and name '${name}'`
      : `Group '${group}' and kind '${kind}'`;
    const where = `${isAllowList ? 'allowed' : 'denied'} ${isOfCluster ? 'cluster' : 'namespaced'} resources`;
    cli.printNote(`${what} is ${isAdded ? 'added to' : 'removed from'} ${where}`);
    return true;
  });
}

async function changeClusterResources(
  cli: Cli,
  args: readonly string[],
  isAllowed: boolean,
  list: string,
): Promise<void> {
  const [project = '', group = '', kind = '', name = ''] = args;
  if (args.length < 3 || args.length > 4) cli.exitWithHelp();
  await changeResources(cli, { project, group, kind, name, isAllowed, list });
}

async function changeNamespacedResources(
  cli: Cli,
  args: readonly string[],
  isAllowed: boolean,
  list: string,
): Promise<void> {
  const [project, group, kind] = takeArguments(cli, args, 3);
  await changeResources(cli, { project, group, kind, isAllowed, list });
}

const allowClusterCommand = command({
  use: 'allow-cluster-resource PROJECT GROUP KIND [NAME]',
  short: 'Adds a cluster-scoped API resource to the allow list and removes it from deny list',
  example: `  # Adds a cluster-scoped API resource with specified GROUP and KIND to the allow list and removes it from deny list for project PROJECT
  argocd proj allow-cluster-resource PROJECT GROUP KIND
  
  # Adds a cluster-scoped API resource with specified GROUP, KIND and NAME pattern to the allow list and removes it from deny list for project PROJECT
  argocd proj allow-cluster-resource PROJECT GROUP KIND NAME`,
  flags: {
    list: text({
      short: 'l',
      usage: "Use deny list or allow list. This can only be 'allow' or 'deny'",
      default: 'allow',
    }),
  },
  run: (cli, args, { list }) => changeClusterResources(cli, args, true, list),
});

const denyClusterCommand = command({
  use: 'deny-cluster-resource PROJECT GROUP KIND',
  short: 'Removes a cluster-scoped API resource from the allow list and adds it to deny list',
  example: `  # Removes a cluster-scoped API resource with specified GROUP and KIND from the allow list and adds it to deny list for project PROJECT
  argocd proj deny-cluster-resource PROJECT GROUP KIND`,
  flags: {
    list: text({
      short: 'l',
      usage: "Use deny list or allow list. This can only be 'allow' or 'deny'",
      default: 'allow',
    }),
  },
  run: (cli, args, { list }) => changeClusterResources(cli, args, false, list),
});

const allowNamespacedCommand = command({
  use: 'allow-namespace-resource PROJECT GROUP KIND',
  short:
    'Removes a namespaced API resource from the deny list or add a namespaced API resource to the allow list',
  example: `  # Removes a namespaced API resource with specified GROUP and KIND from the deny list or add a namespaced API resource to the allow list for project PROJECT
  argocd proj allow-namespace-resource PROJECT GROUP KIND`,
  flags: {
    list: text({
      short: 'l',
      usage: "Use deny list or allow list. This can only be 'allow' or 'deny'",
      default: 'deny',
    }),
  },
  run: (cli, args, { list }) => changeNamespacedResources(cli, args, true, list),
});

const denyNamespacedCommand = command({
  use: 'deny-namespace-resource PROJECT GROUP KIND',
  short:
    'Adds a namespaced API resource to the deny list or removes a namespaced API resource from the allow list',
  example: `  # Adds a namespaced API resource with specified GROUP and KIND from the deny list or removes a namespaced API resource from the allow list for project PROJECT
  argocd proj deny-namespace-resource PROJECT GROUP KIND`,
  flags: {
    list: text({
      short: 'l',
      usage: "Use deny list or allow list. This can only be 'allow' or 'deny'",
      default: 'deny',
    }),
  },
  run: (cli, args, { list }) => changeNamespacedResources(cli, args, false, list),
});

/** The commands that allow and deny resources. */
export const resourceCommands = [
  allowClusterCommand,
  denyClusterCommand,
  allowNamespacedCommand,
  denyNamespacedCommand,
];
