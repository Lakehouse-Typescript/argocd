/** `argocd appset`: sets of applications that are made from a template. */
import type { ApplicationSet, ApplicationSetCondition } from '../../api/types.ts';
import { hasMultipleSources, qualifiedName, sourceOf, sourcesOf } from '../../application/index.ts';
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { equalJson } from '../../json/index.ts';
import { Status, statusOf } from '../../rpc/index.ts';
import { splitYaml } from '../../yaml/index.ts';
import type { Cli } from '../cli.ts';
import { type ApiClient, watchForever } from '../client.ts';
import { Exit } from '../exit.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { parseManifest } from '../manifest.ts';
import {
  field,
  manifestOf,
  printManifests,
  printResource,
  printResources,
  typedJson,
  unknownFormat,
} from '../output.ts';
import { command, group } from '../parser/command.ts';
import { bool, text, texts } from '../parser/flags.ts';
import { readFileOrUrl } from '../remote-file.ts';
import { timeText } from '../time.ts';
import { appNameOf } from './app/common.ts';
import { printHelmParameters, printSource } from './app/details.ts';
import { printApps } from './app/read.ts';

const setService = (client: ApiClient) => client.service('applicationset.ApplicationSetService');

/** How requests name an application set. */
function setNameOf(argument: string, namespace = ''): { name: string; appsetNamespace: string } {
  const { name, appNamespace } = appNameOf(argument, namespace);
  return { name, appsetNamespace: appNamespace };
}

const getCommand = command({
  use: 'get APPSETNAME',
  short: 'Get ApplicationSet details',
  example: `  # Get ApplicationSets
  argocd appset get APPSETNAME
  
  # Get ApplicationSet in a specific namespace using qualified name (namespace/name)
  argocd appset get APPSET_NAMESPACE/APPSETNAME
  
  # Get ApplicationSet in a specific namespace using --appset-namespace flag
  argocd appset get --appset-namespace=APPSET_NAMESPACE APPSETNAME`,
  flags: {
    'appset-namespace': text({
      short: 'N',
      usage: 'Only get ApplicationSet from a namespace (ignored when qualified name is provided)',
    }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
    'show-params': bool({ usage: 'Show ApplicationSet parameters and overrides' }),
  },
  run: async (cli, args, flags) => {
    const [argument] = args;
    if (argument === undefined) return cli.exitWithHelp();
    const service = setService(await cli.connect());
    const query = setNameOf(argument, flags['appset-namespace']);
    const set = await service.get(query, { signal: cli.signal });
    printSet(cli, set, flags.output);
    const isTable = flags.output === 'wide' || flags.output === '';
    if (isTable && flags['show-params']) printHelmParameters(cli, sourceOf(set.spec.template.spec).helm);
  },
});

/** Prints everything about a set. */
function printSet(cli: Cli, set: ApplicationSet, output: string): void {
  if (output === 'json' || output === 'yaml')
    printResource(cli, typedJson('v1alpha1.ApplicationSet', set), output);
  else if (output === 'wide' || output === '') printTables(cli, set);
  else throw unknownFormat(output);
}

function printTables(cli: Cli, set: ApplicationSet): void {
  printSummary(cli, set);
  const conditions = set.status?.conditions ?? [];
  if (conditions.length === 0) return;
  cli.printLine();
  cli.printTable([
    'CONDITION\tSTATUS\tMESSAGE\tLAST TRANSITION',
    ...conditions.map(({ type, status, message, lastTransitionTime }) =>
      [type, status, message, timeText(lastTransitionTime, cli.env)].join('\t'),
    ),
  ]);
  cli.printLine();
}

function printSummary(cli: Cli, set: ApplicationSet): void {
  const { spec } = set.spec.template;
  const { destination = {}, syncPolicy, project } = spec;
  const print = (name: string, value = ''): void => cli.printLine(field(name, value));
  print('Name:', qualifiedName(set));
  print('Project:', project || 'default');
  print('Server:', destination.server || destination.name);
  print('Namespace:', destination.namespace);
  print('Health Status:', set.status?.health?.status);
  cli.printLine(hasMultipleSources(spec) ? 'Sources:' : 'Source:');
  const sources = sourcesOf(spec);
  for (const source of sources.length > 0 ? sources : [sourceOf(spec)]) printSource(cli, source);
  const automated = syncPolicy?.automated;
  const isAutomated = automated !== undefined && automated.enabled !== false;
  const policy = automated?.prune ? 'Automated (Prune)' : 'Automated';
  print('SyncPolicy:', isAutomated ? policy : '<none>');
}

const createCommand = command({
  use: 'create',
  short: 'Create one or more ApplicationSets',
  example: `  # Create ApplicationSets
  argocd appset create <filename or URL> (<filename or URL>...)
  
  # Create ApplicationSet in a specific namespace using
  argocd appset create --appset-namespace=APPSET_NAMESPACE <filename or URL> (<filename or URL>...)
  
  # Dry-run AppSet creation to see what applications would be managed
  argocd appset create --dry-run <filename or URL> -o json | jq -r '.status.resources[].name'`,
  flags: {
    'appset-namespace': text({
      short: 'N',
      usage:
        'Namespace where the ApplicationSet will be created in (ignored when provided YAML file has namespace set in metadata)',
    }),
    'dry-run': bool({
      usage:
        'Allows to evaluate the ApplicationSet template on the server to get a preview of the applications that would be created',
    }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
    upsert: bool({
      usage:
        'Allows to override ApplicationSet with the same name even if supplied ApplicationSet spec is different from existing spec',
    }),
    wait: bool({
      usage:
        "Wait until the ApplicationSet's resources are up to date. Will block indefinitely if the ApplicationSet has errors",
    }),
  },
  run: async (cli, args, flags) => {
    const [file] = args;
    if (file === undefined) return cli.exitWithHelp();
    const client = await cli.connect();
    const sets = await readSets(cli, file);
    if (sets.length === 0) {
      cli.print('No ApplicationSets found while parsing the input file');
      throw new Exit(1);
    }
    for (const set of sets) {
      checkName(cli, set, 'creating ApplicationSet', flags['appset-namespace']);
      await createSet(cli, client, set, flags);
    }
  },
});

interface CreateFlags {
  readonly upsert: boolean;
  readonly 'dry-run': boolean;
  readonly wait: boolean;
  readonly output: string;
}

async function createSet(
  cli: Cli,
  client: ApiClient,
  applicationset: ApplicationSet,
  { upsert, 'dry-run': dryRun, wait, output }: CreateFlags,
): Promise<void> {
  const service = setService(client);
  const { name = '', namespace = '' } = applicationset.metadata;
  const existing = await service
    .get({ name, appsetNamespace: namespace }, { signal: cli.signal })
    .catch((error: unknown) => {
      if (statusOf(error).code === Status.NotFound) return undefined;
      throw error;
    });
  const created = await service.create({ applicationset, upsert, dryRun }, { signal: cli.signal });
  const isChanged = upsert && existing !== undefined && !isSame(existing, created);
  const action = existing === undefined ? 'created' : isChanged ? 'updated' : 'unchanged';
  cli.printNote(`ApplicationSet '${created.metadata.name}' ${action}${dryRun ? ' (dry-run)' : ''}`);
  printSet(cli, created, output);
  if (!wait || dryRun) return;
  await waitUntilCurrent(cli, client, qualifiedName(created));
  cli.printNote(`ApplicationSet '${created.metadata.name}' resources are up to date`);
}

/** Compares what users set. */
const isSame = (a: ApplicationSet, b: ApplicationSet): boolean =>
  equalJson(a.spec, b.spec) &&
  equalJson(a.metadata.labels ?? {}, b.metadata.labels ?? {}) &&
  equalJson(a.metadata.annotations ?? {}, b.metadata.annotations ?? {}) &&
  equalJson(a.metadata.finalizers ?? [], b.metadata.finalizers ?? []);

const watchSet = (cli: Cli, client: ApiClient, fullName: string) => {
  const { name, appsetNamespace: appSetNamespace } = setNameOf(fullName);
  const open = () => setService(client).watch({ name, appSetNamespace }, { signal: cli.signal });
  return watchForever(open, cli.signal);
};

async function waitUntilCurrent(cli: Cli, client: ApiClient, name: string): Promise<void> {
  for await (const { type, applicationSet } of watchSet(cli, client, name)) {
    if (type === 'DELETED')
      throw new ArgoError(
        'ABORTED',
        `ApplicationSet ${quote(name)} was deleted before reaching ResourcesUpToDate`,
      );
    const condition = applicationSet.status?.conditions?.find((item) => item.type === 'ResourcesUpToDate');
    if (condition?.status === 'True') return;
  }
  throw new ArgoError(
    'ABORTED',
    `watch stream closed for ApplicationSet ${quote(name)} before reaching ResourcesUpToDate`,
  );
}

/** Reads the sets in a file or at a URL. */
async function readSets(cli: Cli, file: string): Promise<ApplicationSet[]> {
  const place = `error reading applicationset from file ${file}`;
  const text = await withContext(`${place}: error reading file payload`, readFileOrUrl(cli, file));
  let parts: string[];
  try {
    parts = splitYaml(text);
  } catch (error) {
    throw wrapError(`${place}: error splitting YAML to string`, error);
  }
  try {
    return parts.map((part) => parseManifest('v1alpha1.ApplicationSet', part));
  } catch (error) {
    throw wrapError(`${place}: error unmarshalling appset`, error);
  }
}

/** Checks the name and adds the namespace if there is none. */
function checkName(cli: Cli, { metadata }: ApplicationSet, action: string, namespace: string): void {
  if (!metadata.name)
    throw new ArgoError('INVALID_ARGUMENT', `Error ${action}. ApplicationSet does not have Name field set`);
  if (metadata.namespace || namespace === '') return;
  cli.printLine(
    `ApplicationSet YAML file does not have namespace; using --appset-namespace=${quote(namespace)}.`,
  );
  metadata.namespace = namespace;
}

const generateCommand = command({
  use: 'generate',
  short: 'Generate apps of ApplicationSet rendered templates',
  example: `  # Generate apps of ApplicationSet rendered templates
  argocd appset generate <filename or URL> (<filename or URL>...)
  
  # Generate apps of ApplicationSet rendered templates in a specific namespace
  argocd appset generate --appset-namespace=APPSET_NAMESPACE <filename or URL> (<filename or URL>...)`,
  flags: {
    'appset-namespace': text({
      short: 'N',
      usage:
        'Namespace used for generating Applications (ignored when provided YAML file has namespace set in metadata)',
    }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
  },
  run: async (cli, args, flags) => {
    const [file] = args;
    if (file === undefined) return cli.exitWithHelp();
    const { output } = flags;
    const service = setService(await cli.connect());
    const [applicationSet, ...others] = await readSets(cli, file);
    if (applicationSet === undefined || others.length > 0) {
      cli.print('Input file must contain one ApplicationSet');
      throw new Exit(1);
    }
    checkName(cli, applicationSet, 'generating apps for ApplicationSet', flags['appset-namespace']);
    const answer = await service.generate({ applicationSet }, { signal: cli.signal });
    const apps = answer.applications ?? [];
    if (output === 'json' || output === 'yaml')
      printManifests(
        cli,
        apps.map((app) => manifestOf('Application', app)),
        output,
      );
    else if (output === 'wide' || output === '') printApps(cli, apps, output === 'wide');
    else throw unknownFormat(output);
  },
});

const listCommand = command({
  use: 'list',
  short: 'List ApplicationSets',
  example: `  # List all ApplicationSets
  argocd appset list`,
  flags: {
    'appset-namespace': text({ short: 'N', usage: 'Only list applicationsets in namespace' }),
    output: text({ short: 'o', usage: 'Output format. One of: wide|name|json|yaml', default: 'wide' }),
    project: texts({ short: 'p', usage: 'Filter by project name' }),
    selector: text({ short: 'l', usage: 'List applicationsets by label' }),
  },
  run: async (cli, _args, flags) => {
    const { output, selector, project: projects, 'appset-namespace': appsetNamespace } = flags;
    const service = setService(await cli.connect());
    const query = { selector, projects, appsetNamespace };
    const { items } = await service.list(query, { signal: cli.signal });
    const sets = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        sets.map((set) => typedJson('v1alpha1.ApplicationSet', set)),
        output,
      );
    else if (output === 'name') for (const set of sets) cli.printLine(qualifiedName(set));
    else if (output === 'wide' || output === '') printSets(cli, sets, output === 'wide');
    else throw unknownFormat(output);
  },
});

function printSets(cli: Cli, sets: readonly ApplicationSet[], isWide: boolean): void {
  const rows = sets.map((set) => {
    const { template, syncPolicy } = set.spec;
    const conditions = (set.status?.conditions ?? []).filter(({ status }) => status === 'True');
    const { repoURL, path = '', targetRevision = '' } = sourceOf(template.spec);
    return [
      qualifiedName(set),
      template.spec.project,
      syncPolicyText(syncPolicy),
      set.status?.health?.status ?? '',
      `[${conditions.map((condition) => conditionText(cli, condition)).join(' ')}]`,
      ...(isWide ? [repoURL, path, targetRevision] : []),
    ].join('\t');
  });
  const header = 'NAME\tPROJECT\tSYNCPOLICY\tHEALTH\tCONDITIONS';
  cli.printTable([isWide ? `${header}\tREPO\tPATH\tTARGET` : header, ...rows]);
}

/** The original prints its data structures here. */
function syncPolicyText(policy: ApplicationSet['spec']['syncPolicy']): string {
  if (!policy) return 'nil';
  const { preserveResourcesOnDeletion = false, applicationsSync } = policy;
  const sync = applicationsSync === undefined ? 'nil' : `*${applicationsSync}`;
  return `&ApplicationSetSyncPolicy{PreserveResourcesOnDeletion:${preserveResourcesOnDeletion},ApplicationsSync:${sync},}`;
}

const conditionText = (cli: Cli, condition: ApplicationSetCondition): string => {
  const { type, message, lastTransitionTime, status, reason } = condition;
  return `{${[type, message, timeText(lastTransitionTime, cli.env), status, reason].join(' ')}}`;
};

const deleteCommand = command({
  use: 'delete',
  short: 'Delete one or more ApplicationSets',
  example: `  # Delete an applicationset
  argocd appset delete APPSETNAME (APPSETNAME...)
  
  # Delete ApplicationSet in a specific namespace using qualified name (namespace/name)
  argocd appset delete APPSET_NAMESPACE/APPSETNAME
  
  # Delete ApplicationSet in a specific namespace using --appset-namespace flag
  argocd appset delete --appset-namespace=APPSET_NAMESPACE APPSETNAME`,
  flags: {
    'appset-namespace': text({
      short: 'N',
      usage:
        'Namespace where the ApplicationSet will be deleted from (ignored when qualified name is provided)',
    }),
    wait: bool({ usage: 'Wait until deletion of the applicationset(s) completes' }),
    yes: bool({
      short: 'y',
      usage: 'Turn off prompting to confirm cascaded deletion of Application resources',
    }),
  },
  run: async (cli, args, flags) => {
    if (args.length === 0) cli.exitWithHelp();
    const client = await cli.connect();
    const service = setService(client);
    const mustAsk = cli.io.isOutputTerminal && !flags.yes;
    let isForAll = false;
    for (const argument of args) {
      const query = setNameOf(argument, flags['appset-namespace']);
      const start = `Are you sure you want to delete '${argument}' and all its Applications? [y/n`;
      const questions = {
        one: `${start}] `,
        many: `${start}/a] where 'a' is to delete all specified ApplicationSets and their Applications without prompting`,
      };
      let isConfirmed = isForAll;
      if (!isForAll) ({ isConfirmed, isForAll } = await cli.confirmEach(questions, args.length, mustAsk));
      if (!isConfirmed) {
        cli.printLine(`The command to delete '${argument}' was cancelled.`);
        continue;
      }
      await service.delete(query, { signal: cli.signal });
      if (flags.wait) await waitForDeletion(cli, client, argument, query);
      cli.printLine(`applicationset '${argument}' deleted`);
    }
  },
});

async function waitForDeletion(
  cli: Cli,
  client: ApiClient,
  argument: string,
  query: ReturnType<typeof setNameOf>,
): Promise<void> {
  try {
    await setService(client).get(query, { signal: cli.signal });
  } catch {
    return;
  }
  for await (const { type } of watchSet(cli, client, argument)) if (type === 'DELETED') return;
}

/** `argocd appset` */
export const appSetCommand = group({
  use: 'appset',
  short: 'Manage ApplicationSets',
  example: `  # Get an ApplicationSet.
  argocd appset get APPSETNAME
  
  # List all the ApplicationSets
  argocd appset list
  
  # Create an ApplicationSet from a YAML stored in a file or at given URL
  argocd appset create <filename or URL> (<filename or URL>...)
  
  # Delete an ApplicationSet
  argocd appset delete APPSETNAME (APPSETNAME...)
  
  # Namespace precedence for --appset-namespace (-N):
  # - get/delete: if the argument is namespace/name, that namespace wins; -N is ignored.
  # - create/generate: metadata.namespace in the YAML wins when set; -N applies only when the manifest omits namespace.`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [getCommand, createCommand, listCommand, deleteCommand, generateCommand],
});
