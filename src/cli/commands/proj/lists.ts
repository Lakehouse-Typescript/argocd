/** `argocd proj add-…` and `remove-…`: entries of the lists in a project. */
import type { AppProjectSpec } from '../../../api/types.ts';
import { sameUrl } from '../../../git/url.ts';
import { takeArguments } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { changeSpec } from './common.ts';
import { keyIdOf } from './flags.ts';

type ListName = {
  [K in keyof AppProjectSpec]-?: NonNullable<AppProjectSpec[K]> extends unknown[] ? K : never;
}[keyof AppProjectSpec];
type Item<N extends ListName> = NonNullable<AppProjectSpec[N]>[number];

/** Takes the first item that matches out of a list. False when there is none. */
function removeFirst<T>(list: T[] | undefined, isMatch: (item: T) => boolean): boolean {
  const index = list?.findIndex(isMatch) ?? -1;
  if (index >= 0) list?.splice(index, 1);
  return index >= 0;
}

/** Adds an item, or ends the program with `message` when one matches already. */
function addItem<N extends ListName>(
  cli: Cli,
  spec: AppProjectSpec,
  name: N,
  item: Item<N>,
  isSame: (other: Item<N>) => boolean,
  message: string,
): undefined {
  const items: Item<N>[] = spec[name] ?? [];
  if (items.some(isSame)) cli.fatal(message);
  Object.assign(spec, { [name]: [...items, item] });
}

const addSignatureKeyCommand = command({
  use: 'add-signature-key PROJECT KEY-ID',
  short: 'Add GnuPG signature key to project (DEPRECATED)',
  example: `  # Add GnuPG signature key KEY-ID to project PROJECT
  argocd proj add-signature-key PROJECT KEY-ID`,
  deprecated:
    'Managing project signature keys through CLI is deprecated, migrate to Source Integrity defined in AppProject manifest',
  flags: {},
  run: async (cli, args) => {
    const [project, keyID] = takeArguments(cli, args, 2);
    keyIdOf(cli, keyID);
    await changeSpec(cli, project, (spec) =>
      addItem(
        cli,
        spec,
        'signatureKeys',
        { keyID },
        (other) => other.keyID === keyID,
        'Specified signature key is already defined in project',
      ),
    );
  },
});

const removeSignatureKeyCommand = command({
  use: 'remove-signature-key PROJECT KEY-ID',
  short: 'Remove GnuPG signature key from project (DEPRECATED)',
  example: `  # Remove GnuPG signature key KEY-ID from project PROJECT
  argocd proj remove-signature-key PROJECT KEY-ID`,
  deprecated:
    'Managing project signature keys through CLI is deprecated, migrate to Source Integrity defined in AppProject manifest',
  flags: {},
  run: async (cli, args) => {
    const [project, keyID] = takeArguments(cli, args, 2);
    await changeSpec(cli, project, (spec) => {
      if (!removeFirst(spec.signatureKeys, (key) => key.keyID === keyID))
        cli.fatal('Specified signature key is not configured for project');
    });
  },
});

const addDestinationCommand = command({
  use: 'add-destination PROJECT SERVER/NAME NAMESPACE',
  short: 'Add project destination',
  example: `  # Add project destination using a server URL (SERVER) in the specified namespace (NAMESPACE) on the project with name PROJECT
  argocd proj add-destination PROJECT SERVER NAMESPACE
  
  # Add project destination using a server name (NAME) in the specified namespace (NAMESPACE) on the project with name PROJECT
  argocd proj add-destination PROJECT NAME NAMESPACE --name`,
  flags: {
    name: bool({ usage: 'Use name as destination instead server' }),
  },
  run: async (cli, args, flags) => {
    const [project, cluster, namespace] = takeArguments(cli, args, 3);
    const field = flags.name ? 'name' : 'server';
    await changeSpec(cli, project, (spec) =>
      addItem(
        cli,
        spec,
        'destinations',
        { [field]: cluster, namespace },
        (other) => cluster !== '' && other[field] === cluster && (other.namespace ?? '') === namespace,
        'Specified destination is already defined in project',
      ),
    );
  },
});

const removeDestinationCommand = command({
  use: 'remove-destination PROJECT SERVER NAMESPACE',
  short: 'Remove project destination',
  example: `  # Remove the destination (SERVER) from the specified namespace (NAMESPACE) on the project with name PROJECT
  argocd proj remove-destination PROJECT SERVER NAMESPACE`,
  flags: {},
  run: async (cli, args) => {
    const [project, server, namespace] = takeArguments(cli, args, 3);
    await changeSpec(cli, project, (spec) => {
      const isSame = (other: Item<'destinations'>): boolean =>
        (other.namespace ?? '') === namespace && (other.server ?? '') === server;
      if (!removeFirst(spec.destinations, isSame))
        cli.fatal('Specified destination does not exist in project');
    });
  },
});

type ServiceAccount = Item<'destinationServiceAccounts'>;

const sameAccount =
  (account: ServiceAccount) =>
  (other: ServiceAccount): boolean =>
    other.server === account.server &&
    (other.namespace ?? '') === account.namespace &&
    other.defaultServiceAccount === account.defaultServiceAccount;

const addServiceAccountCommand = command({
  use: 'add-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT',
  short: "Add project destination's default service account",
  example: `  # Add project destination service account (SERVICE_ACCOUNT) for a server URL (SERVER) in the specified namespace (NAMESPACE) on the project with name PROJECT
  argocd proj add-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT
  
  # Add project destination service account (SERVICE_ACCOUNT) from a different namespace
  argocd proj add-destination PROJECT SERVER NAMESPACE SERVICE_ACCOUNT --service-account-namespace <service_account_namespace>`,
  flags: {
    'service-account-namespace': text({
      usage: 'Use service-account-namespace as namespace where the service account is present',
    }),
  },
  run: async (cli, args, flags) => {
    const [project, server, namespace, name] = takeArguments(cli, args, 4);
    const home = flags['service-account-namespace'];
    if (home.includes('*'))
      cli.fatal('service-account-namespace for DestinationServiceAccount must not contain wildcards');
    if (name.includes('*'))
      cli.fatal('ServiceAccount for DestinationServiceAccount must not contain wildcards');
    const account = { server, namespace, defaultServiceAccount: home === '' ? name : `${home}:${name}` };
    const isSame = sameAccount(account);
    await changeSpec(cli, project, (spec) =>
      addItem(
        cli,
        spec,
        'destinationServiceAccounts',
        account,
        (other) => server !== '' && name !== '' && isSame(other),
        'Specified destination service account is already defined in project',
      ),
    );
  },
});

const removeServiceAccountCommand = command({
  use: 'remove-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT',
  short: 'Remove default destination service account from the project',
  example: `  # Remove the destination service account (SERVICE_ACCOUNT) from the specified destination (SERVER and NAMESPACE combination) on the project with name PROJECT
  argocd proj remove-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT`,
  flags: {},
  run: async (cli, args) => {
    const [project, server, namespace, defaultServiceAccount] = takeArguments(cli, args, 4);
    const isSame = sameAccount({ server, namespace, defaultServiceAccount });
    await changeSpec(cli, project, (spec) => {
      const accounts = spec.destinationServiceAccounts ?? [];
      const left = accounts.filter((other) => !isSame(other));
      if (left.length === accounts.length)
        cli.fatal('Specified destination service account does not exist in project');
      spec.destinationServiceAccounts = left;
    });
  },
});

const addOrphanedIgnoreCommand = command({
  use: 'add-orphaned-ignore PROJECT GROUP KIND',
  short: 'Add a resource to orphaned ignore list',
  example: `  # Add a resource of the specified GROUP and KIND to orphaned ignore list on the project with name PROJECT
  argocd proj add-orphaned-ignore PROJECT GROUP KIND
  
  # Add resources of the specified GROUP and KIND using a NAME pattern to orphaned ignore list on the project with name PROJECT
  argocd proj add-orphaned-ignore PROJECT GROUP KIND --name NAME`,
  flags: {
    name: text({ usage: 'Resource name pattern' }),
  },
  run: async (cli, args, { name }) => {
    const [project, group, kind] = takeArguments(cli, args, 3);
    await changeSpec(cli, project, (spec) => {
      const ignored = spec.orphanedResources?.ignore ?? [];
      if (ignored.some(sameResource({ group, kind, name })))
        cli.fatal('Specified resource is already defined in the orphaned ignore list of project');
      spec.orphanedResources = { ...spec.orphanedResources, ignore: [...ignored, { group, kind, name }] };
    });
  },
});

const removeOrphanedIgnoreCommand = command({
  use: 'remove-orphaned-ignore PROJECT GROUP KIND',
  short: 'Remove a resource from orphaned ignore list',
  example: `  # Remove a resource of the specified GROUP and KIND from orphaned ignore list on the project with name PROJECT
  argocd proj remove-orphaned-ignore PROJECT GROUP KIND
  
  # Remove resources of the specified GROUP and KIND using a NAME pattern from orphaned ignore list on the project with name PROJECT
  argocd proj remove-orphaned-ignore PROJECT GROUP KIND --name NAME`,
  flags: {
    name: text({ usage: 'Resource name pattern' }),
  },
  run: async (cli, args, { name }) => {
    const [project, group, kind] = takeArguments(cli, args, 3);
    await changeSpec(cli, project, (spec) => {
      const settings = spec.orphanedResources;
      if (!settings)
        return cli.fatal('Specified resource does not exist in the orphaned ignore list of project');
      if (!removeFirst(settings.ignore, sameResource({ group, kind, name })))
        cli.fatal('Specified resource does not exist in the orphaned ignore of project');
      return true;
    });
  },
});

interface Resource {
  readonly group?: string;
  readonly kind?: string;
  readonly name?: string;
}

/** Compares resources; missing fields are the same as empty ones. */
export const sameResource =
  ({ group = '', kind = '', name = '' }: Resource) =>
  (other: Resource): boolean =>
    (other.group ?? '') === group && (other.kind ?? '') === kind && (other.name ?? '') === name;

const addSourceCommand = command({
  use: 'add-source PROJECT URL',
  short: 'Add project source repository',
  example: `  # Add a source repository (URL) to the project with name PROJECT
  argocd proj add-source PROJECT URL`,
  flags: {},
  run: async (cli, args) => {
    const [project, url] = takeArguments(cli, args, 2);
    await changeSpec(cli, project, (spec) => {
      const repositories = spec.sourceRepos ?? [];
      const allowed = repositories.find((item) => item === '*' || sameUrl(item, url));
      if (allowed !== undefined) {
        cli.printLine(`Source repository '${allowed}' already allowed in project`);
        return false;
      }
      spec.sourceRepos = [...repositories, url];
      return true;
    });
  },
});

const removeSourceCommand = command({
  use: 'remove-source PROJECT URL',
  short: 'Remove project source repository',
  example: `  # Remove URL source repository to project PROJECT
  argocd proj remove-source PROJECT URL`,
  flags: {},
  run: async (cli, args) => {
    const [project, url] = takeArguments(cli, args, 2);
    await changeSpec(cli, project, (spec) => {
      const isRemoved = removeFirst(spec.sourceRepos, (item) => item === url);
      if (!isRemoved) cli.printLine(`Source repository '${url}' does not exist in project`);
      return isRemoved;
    });
  },
});

const addSourceNamespaceCommand = command({
  use: 'add-source-namespace PROJECT NAMESPACE',
  short: 'Add source namespace to the AppProject',
  example: `  # Add Kubernetes namespace as source namespace to the AppProject where application resources are allowed to be created in.
  argocd proj add-source-namespace PROJECT NAMESPACE`,
  flags: {},
  run: async (cli, args) => {
    const [project, namespace] = takeArguments(cli, args, 2);
    await changeSpec(cli, project, (spec) => {
      const namespaces = spec.sourceNamespaces ?? [];
      if (namespaces.includes('*') || namespaces.includes(namespace)) {
        cli.printLine("Source namespace '*' already allowed in project");
        return false;
      }
      spec.sourceNamespaces = [...namespaces, namespace];
      return true;
    });
  },
});

const removeSourceNamespaceCommand = command({
  use: 'remove-source-namespace PROJECT NAMESPACE',
  short: 'Removes the source namespace from the AppProject',
  example: `  # Remove source NAMESPACE in PROJECT
  argocd proj remove-source-namespace PROJECT NAMESPACE`,
  flags: {},
  run: async (cli, args) => {
    const [project, namespace] = takeArguments(cli, args, 2);
    await changeSpec(cli, project, (spec) => {
      const isRemoved = removeFirst(spec.sourceNamespaces, (item) => item === namespace && item !== '*');
      if (!isRemoved)
        cli.printLine(`Source namespace '${namespace}' does not exist in project or cannot be removed`);
      return isRemoved;
    });
  },
});

/** The commands that change lists. */
export const listChangeCommands = [
  addSignatureKeyCommand,
  removeSignatureKeyCommand,
  addDestinationCommand,
  removeDestinationCommand,
  addServiceAccountCommand,
  removeServiceAccountCommand,
  addOrphanedIgnoreCommand,
  removeOrphanedIgnoreCommand,
  addSourceCommand,
  removeSourceCommand,
  addSourceNamespaceCommand,
  removeSourceNamespaceCommand,
];
