/** `argocd proj create`, `set`, `edit`, `delete`, `list` and `get`. */
import type { AppProject } from '../../../api/types.ts';
import { ArgoError, errorMessage, withContext } from '../../../errors.ts';
import { configuredIntegrityChecks, effectiveSourceIntegrity } from '../../../project/source-integrity.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { editText } from '../../editor.ts';
import { MANIFEST_EXTENSIONS, parseEdited } from '../../manifest.ts';
import { printResource, printResources, typedJson, unknownFormat, yamlOf } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { openProject, projectService, updateProject } from './common.ts';
import { applyProjectFlags, constructProject, projectFlags } from './flags.ts';

/** `argocd proj create` */
export const createCommand = command({
  use: 'create PROJECT',
  short: 'Create a project',
  example: `  # Create a new project with name PROJECT
  argocd proj create PROJECT
  
  # Create a new project with name PROJECT from a file or URL to a Kubernetes manifest
  argocd proj create PROJECT -f FILE|URL`,
  flags: {
    ...projectFlags,
    file: text({
      short: 'f',
      usage: 'Filename or URL to Kubernetes manifests for the project',
      extensions: MANIFEST_EXTENSIONS,
    }),
    upsert: bool({
      usage:
        'Allows to override a project with the same name even if supplied project spec is different from existing spec',
    }),
  },
  run: async (cli, args, { file, upsert }) => {
    const project = await constructProject(cli, file, args);
    const service = projectService(await cli.connect());
    await service.create({ project, upsert }, { signal: cli.signal });
  },
});

/** `argocd proj set` */
export const setCommand = command({
  use: 'set PROJECT',
  short: 'Set project parameters',
  example: `  # Set project parameters with some allowed cluster resources [RES1,RES2,...] for project with name PROJECT
  argocd proj set PROJECT --allow-cluster-resource [RES1,RES2,...]
  
  # Set project parameters with some denied namespaced resources [RES1,RES2,...] for project with name PROJECT
  argocd proj set PROJECT ---deny-namespaced-resource [RES1,RES2,...]`,
  flags: {
    ...projectFlags,
  },
  run: async (cli, args) => {
    const [name] = args;
    if (name === undefined) return cli.exitWithHelp();
    const { client, project } = await openProject(cli, name);
    if (!cli.flags.list().some(({ isSet }) => isSet)) {
      cli.log.error('Please set at least one option to update');
      cli.exitWithHelp();
    }
    applyProjectFlags(cli, project.spec);
    await updateProject(cli, client, project);
  },
});

/** `argocd proj edit` */
export const editCommand = command({
  use: 'edit PROJECT',
  short: 'Edit project',
  example: `  # Edit the information on project with name PROJECT
  argocd proj edit PROJECT`,
  flags: {},
  run: async (cli, args) => {
    const name = onlyArgument(cli, args);
    const { client, project } = await openProject(cli, name);
    const text = yamlOf(typedJson('v1alpha1.AppProjectSpec', project.spec));
    await editText(cli, `${name}-edit.yaml`, text, async (edited) => {
      const spec = parseEdited('v1alpha1.AppProjectSpec', edited);
      const current = await withContext(
        'could not get project by project name',
        projectService(client).get({ name }, { signal: cli.signal }),
      );
      try {
        await updateProject(cli, client, { ...current, spec });
      } catch (error) {
        throw new ArgoError('ABORTED', `failed to update project:\n${errorMessage(error)}`, { cause: error });
      }
    });
  },
});

/** `argocd proj delete` */
export const deleteCommand = command({
  use: 'delete PROJECT',
  short: 'Delete project',
  example: `  # Delete the project with name PROJECT
  argocd proj delete PROJECT`,
  flags: {},
  run: async (cli, args) => {
    if (args.length === 0) cli.exitWithHelp();
    const service = projectService(await cli.connect());
    for (const name of args)
      if (await cli.confirm(`Are you sure you want to delete ${name}? [y/n]`))
        await service.delete({ name }, { signal: cli.signal });
      else cli.printLine(`The command to delete ${name} was cancelled.`);
  },
});

/** `argocd proj list` */
export const listCommand = command({
  use: 'list',
  short: 'List projects',
  example: `  # List all available projects
  argocd proj list
  
  # List all available projects in yaml format (other options are "json" and "name")
  argocd proj list -o yaml`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, _args, { output }) => {
    const service = projectService(await cli.connect());
    const { items = [] } = await service.list({}, { signal: cli.signal });
    const projects = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        projects.map((project) => typedJson('v1alpha1.AppProject', project)),
        output,
      );
    else if (output === 'name') for (const { metadata } of projects) cli.printLine(metadata.name);
    else if (output === 'wide' || output === '')
      cli.printTable([PROJECT_COLUMNS, ...projects.map((project) => projectRow(cli, project))]);
    else throw unknownFormat(output);
  },
});

const NONE = '<none>';
const PROJECT_COLUMNS =
  'NAME\tDESCRIPTION\tDESTINATIONS\tSOURCES\tCLUSTER-RESOURCE-WHITELIST\tNAMESPACE-RESOURCE-BLACKLIST\tSOURCE-INTEGRITY\tORPHANED-RESOURCES\tDESTINATION-SERVICE-ACCOUNTS';

/** Nothing, the only item, or how many there are. */
function summary(texts: readonly string[], many: string): string {
  if (texts.length > 1) return `${texts.length} ${many}`;
  return texts[0] ?? NONE;
}

const destinationTexts = ({ spec }: AppProject): string[] =>
  (spec.destinations ?? []).map(({ server = '', namespace = '' }) => `${server},${namespace}`);

const kindTexts = (items: AppProject['spec']['clusterResourceWhitelist']): string[] =>
  (items ?? []).map(({ group = '', kind = '' }) => `${group}/${kind}`);

function orphanedText({ spec: { orphanedResources: settings } }: AppProject): string {
  if (!settings) return 'disabled';
  const { warn = false, ignore = [] } = settings;
  return `enabled (warn=${warn}${ignore?.length ? `, ignored ${ignore.length}` : ''})`;
}

function projectRow(cli: Cli, project: AppProject): string {
  const { metadata, spec } = project;
  const accounts = (spec.destinationServiceAccounts ?? []).map(
    ({ server = '', namespace = '', defaultServiceAccount = '' }) =>
      `${server},${namespace},${defaultServiceAccount}`,
  );
  const denied = spec.namespaceResourceBlacklist?.length ?? 0;
  const checks = configuredIntegrityChecks(effectiveSourceIntegrity(project, cli.log));
  return [
    metadata.name,
    spec.description ?? '',
    summary(destinationTexts(project), 'destinations'),
    summary(spec.sourceRepos ?? [], 'repos'),
    summary(kindTexts(spec.clusterResourceWhitelist), 'resources'),
    denied === 0 ? NONE : `${denied} resources`,
    checks.join(', ') || NONE,
    orphanedText(project),
    summary(accounts, 'destinationServiceAccounts'),
  ].join('\t');
}

/** `argocd proj get` */
export const getCommand = command({
  use: 'get PROJECT',
  short: 'Get project details',
  example: `  # Get details from project PROJECT
  argocd proj get PROJECT
  
  # Get details from project PROJECT in yaml format
  argocd proj get PROJECT -o yaml`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
  },
  run: async (cli, args, { output }) => {
    const name = onlyArgument(cli, args);
    const service = projectService(await cli.connect());
    const {
      project = { metadata: {}, spec: {} },
      repositories = [],
      clusters = [],
    } = await service.getDetailedProject({ name }, { signal: cli.signal });
    if (output === 'json' || output === 'yaml')
      return printResource(cli, typedJson('v1alpha1.AppProject', project), output);
    if (output !== 'wide' && output !== '') throw unknownFormat(output);
    const { metadata, spec } = project;
    const keys = (spec.signatureKeys ?? []).map(({ keyID }) => keyID);
    const lines: [title: string, values: readonly string[]][] = [
      ['Name:', [metadata.name ?? '']],
      ['Description:', [spec.description ?? '']],
      ['Destinations:', destinationTexts(project)],
      ['Repositories:', spec.sourceRepos ?? []],
      ['Source Namespaces:', spec.sourceNamespaces ?? []],
      ['Scoped Repositories:', repositories.map(({ repo = '' }) => repo)],
      ['Allowed Cluster Resources:', kindTexts(spec.clusterResourceWhitelist)],
      ['Scoped Clusters:', clusters.map(({ server = '' }) => server)],
      ['Denied Namespaced Resources:', kindTexts(spec.namespaceResourceBlacklist)],
      ['Signature keys:', keys.length === 0 ? [] : [keys.join(', ')]],
      ['Orphaned Resources:', [orphanedText(project)]],
    ];
    for (const [title, values] of lines) printValues(cli, title, values);
  },
});

const TITLE_WIDTH = 29;

/** One line per value; only the first one has the title. */
function printValues(cli: Cli, title: string, values: readonly string[]): void {
  cli.printLine(title.padEnd(TITLE_WIDTH) + (values[0] ?? NONE));
  for (const value of values.slice(1)) cli.printLine(' '.repeat(TITLE_WIDTH) + value);
}
