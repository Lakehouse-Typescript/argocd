/** `argocd app sync` and `rollback`. */
import type { Application, Info, RevisionHistory, SyncStrategy } from '../../../api/types.ts';
import { hasMultipleSources, qualifiedName } from '../../../application/index.ts';
import { ArgoError, errorMessage } from '../../../errors.ts';
import { durationToString } from '../../../gotemplate/time.ts';
import { withoutEmpty } from '../../../json/index.ts';
import { gvkOf, labelsOf, nameOf } from '../../../kube/types.ts';
import type { messages } from '../../../rpc/index.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { parseLabels } from '../../labels.ts';
import { parseNumber } from '../../numbers.ts';
import { command } from '../../parser/command.ts';
import {
  bool,
  duration,
  type FlagValues,
  int,
  int64,
  int64s,
  text,
  texts,
  uint,
} from '../../parser/flags.ts';
import {
  type AppName,
  appNameOf,
  appService,
  checkRevisions,
  getApp,
  positionOf,
  withNamespace,
} from './common.ts';
import { automation } from './details.ts';
import { printPreview, wantsServerSideDiff } from './diff.ts';
import { loadLocalManifests } from './local.ts';
import { objectsOf } from './objects.ts';
import { parseSelections, type Selection, selectedResources } from './resource-states.ts';
import { type WaitResult, waitForApp } from './wait.ts';

const syncFlags = {
  'app-namespace': text({ short: 'N', usage: 'Only sync an application in namespace' }),
  'apply-out-of-sync-only': bool({ usage: 'Sync only out-of-sync resources' }),
  assumeYes: bool({ usage: 'Assume yes as answer for all user queries or prompts' }),
  async: bool({ usage: 'Do not wait for application to sync before continuing' }),
  'dry-run': bool({ usage: 'Preview apply without affecting cluster' }),
  force: bool({ usage: 'Use a force apply' }),
  'ignore-normalizer-jq-execution-timeout': duration({
    usage: 'Set ignore normalizer JQ execution timeout',
    default: 1_000_000_000n,
  }),
  info: texts({
    usage: 'A list of key-value pairs during sync process. These infos will be persisted in app.',
  }),
  label: texts({
    usage: 'Sync only specific resources with a label. This option may be specified repeatedly.',
  }),
  local: text({ usage: 'Path to a local directory. When this flag is present no git queries will be made' }),
  'local-repo-root': text({
    usage: 'Path to the repository root. Used together with --local allows setting the repository root',
    default: '/',
  }),
  output: text({
    short: 'o',
    usage: 'Output format. One of: json|yaml|wide|tree|tree=detailed',
    default: 'wide',
  }),
  'preview-changes': bool({
    usage:
      'Preview difference against the target and live state before syncing app and wait for user confirmation',
  }),
  project: texts({
    usage: 'Sync apps that belong to the specified projects. This option may be specified repeatedly.',
  }),
  prune: bool({ usage: 'Allow deleting unexpected resources' }),
  replace: bool({ usage: 'Use a kubectl create/replace instead apply' }),
  resource: texts({
    usage:
      "Sync only specific resources as GROUP:KIND:NAME or !GROUP:KIND:NAME. Fields may be blank and '*' can be used. This option may be specified repeatedly",
  }),
  'retry-backoff-duration': duration({
    usage: 'Retry backoff base duration. Input needs to be a duration (e.g. 2m, 1h)',
    default: 5_000_000_000n,
  }),
  'retry-backoff-factor': int64({
    usage: 'Factor multiplies the base duration after each failed retry',
    default: 2,
  }),
  'retry-backoff-max-duration': duration({
    usage: 'Max retry backoff duration. Input needs to be a duration (e.g. 2m, 1h)',
    default: 180_000_000_000n,
  }),
  'retry-limit': int64({ usage: 'Max number of allowed sync retries' }),
  'retry-refresh': bool({
    usage: 'Indicates if the latest revision should be used on retry instead of the initial one',
  }),
  revision: text({ usage: 'Sync to a specific revision. Preserves parameter overrides' }),
  revisions: texts({ usage: 'Show manifests at specific revisions for source position in source-positions' }),
  selector: text({
    short: 'l',
    usage:
      "Sync apps that match this label. Supports '=', '==', '!=', in, notin, exists & not exists. Matching apps must satisfy all of the specified label constraints.",
  }),
  'server-side': bool({ usage: 'Use server-side apply while syncing the application' }),
  'server-side-diff-concurrency': int({
    usage:
      'Max concurrent batches for server-side diff. -1 = unlimited, 1 = sequential, 2+ = concurrent (0 = invalid)',
    default: -1,
  }),
  'server-side-diff-max-batch-kb': int({
    usage: 'Max batch size in KB for server-side diff. Smaller values are safer for proxies',
    default: 250,
  }),
  'source-names': texts({ usage: 'List of source names. Default is an empty array.' }),
  'source-positions': int64s({
    usage: 'List of source positions. Default is empty array. Counting start at 1.',
  }),
  strategy: text({ usage: 'Sync strategy (one of: apply|hook)' }),
  timeout: uint({ usage: 'Time out after this many seconds' }),
};

type SyncOptions = FlagValues<typeof syncFlags>;

/** `argocd app sync` */
export const syncCommand = command({
  use: 'sync [APPNAME... | -l selector | --project project-name]',
  short: 'Sync an application to its target state',
  example: `  # Sync an app
  argocd app sync my-app

  # Sync multiples apps
  argocd app sync my-app other-app

  # Sync apps by label, in this example we sync apps that are children of another app (aka app-of-apps)
  argocd app sync -l app.kubernetes.io/instance=my-app
  argocd app sync -l app.kubernetes.io/instance!=my-app
  argocd app sync -l app.kubernetes.io/instance
  argocd app sync -l '!app.kubernetes.io/instance'
  argocd app sync -l 'app.kubernetes.io/instance notin (my-app,other-app)'

  # Sync a multi-source application for specific revision of specific sources
  argocd app sync my-app --revisions 0.0.1 --source-positions 1 --revisions 0.0.2 --source-positions 2
  argocd app sync my-app --revisions 0.0.1 --source-names my-chart --revisions 0.0.2 --source-names my-values

  # Sync a specific resource
  # Resource should be formatted as GROUP:KIND:NAME. If no GROUP is specified then :KIND:NAME
  argocd app sync my-app --resource :Service:my-service
  argocd app sync my-app --resource argoproj.io:Rollout:my-rollout
  argocd app sync my-app --resource '!apps:Deployment:my-service'
  argocd app sync my-app --resource apps:Deployment:my-service --resource :Service:my-service
  argocd app sync my-app --resource '!*:Service:*'
  # Specify namespace if the application has resources with the same name in different namespaces
  argocd app sync my-app --resource argoproj.io:Rollout:my-namespace/my-rollout`,
  flags: {
    ...syncFlags,
  },
  run: async (cli, args, flags) => {
    const { selector, project: projects } = flags;
    if (args.length === 0 && selector === '' && projects.length === 0) cli.exitWithHelp();
    checkArguments(cli, args, flags);
    const client = await cli.connect();
    const sync = new Sync(cli, client, flags, await positionsOf(cli, client, args, flags));
    for (const name of [...args, ...(await foundNames(cli, client, flags))])
      if (!(await sync.run(withNamespace(name, flags['app-namespace'])))) return;
  },
});

function checkArguments(cli: Cli, args: readonly string[], flags: SyncOptions): void {
  const { revisions, 'source-positions': positions, 'source-names': names } = flags;
  if (args.length > 1 && flags.selector !== '')
    cli.fatal('Cannot use selector option when application name(s) passed as argument(s)');
  for (const [name, { length }] of [
    ['source-positions', positions],
    ['source-names', names],
  ] as const)
    if (args.length !== 1 && revisions.length + length > 0)
      cli.fatal(
        `Cannot use --revisions and --${name} options when 0 or more than 1 application names are passed as argument(s)`,
      );
  checkRevisions(cli, { revisions, positions: positions.map(Number), names });
}

/** The positions of the sources that have their own revision. */
async function positionsOf(
  cli: Cli,
  client: ApiClient,
  args: readonly string[],
  flags: SyncOptions,
): Promise<number[]> {
  const [argument = ''] = args;
  const names = flags['source-names'];
  if (names.length === 0) return flags['source-positions'].map(Number);
  const { name, appNamespace } = appNameOf(argument, flags['app-namespace']);
  const app = await getApp(cli, client, { name, ...withoutEmpty({ appNamespace }) });
  return names.map((source) => positionOf(cli, app, source));
}

/** The names of the applications with the labels or projects that the user wants. */
async function foundNames(cli: Cli, client: ApiClient, flags: SyncOptions): Promise<string[]> {
  const { selector, project: projects, 'app-namespace': appNamespace } = flags;
  if (selector === '' && projects.length === 0) return [];
  const query = { selector, appNamespace, projects };
  const { items } = await appService(client).list(query, { signal: cli.signal });
  if (items?.length) return items.map(qualifiedName);
  return cli.fatal(
    `No matching apps found for filter:${selector === '' ? '' : ` selector ${selector}`}${
      projects.length === 0 ? '' : ` projects [${projects.join(' ')}]`
    }`,
  );
}

/** Syncs applications one after the other. */
class Sync {
  readonly #cli: Cli;
  readonly #client: ApiClient;
  readonly #flags: SyncOptions;
  readonly #positions: readonly number[];
  readonly #labels: ReadonlyMap<string, string>;
  /** Texts that choose resources; those that labels have found in one application stay for the next. */
  readonly #resources: string[];
  #settings: Promise<messages.Settings> | undefined;

  constructor(cli: Cli, client: ApiClient, flags: SyncOptions, positions: readonly number[]) {
    this.#cli = cli;
    this.#client = client;
    this.#flags = flags;
    this.#positions = positions;
    this.#labels = new Map(Object.entries(parseLabels(flags.label)));
    this.#resources = [...flags.resource];
  }

  /** Syncs one application. False when the command shall end because there is nothing to do. */
  async run(fullName: string): Promise<boolean> {
    const cli = this.#cli;
    const flags = this.#flags;
    const name = appNameOf(fullName);
    if (this.#labels.size > 0) await this.#findByLabels(name);
    const selections = parseSelections(this.#resources);
    const app = await getApp(cli, this.#client, name);
    if (hasMultipleSources(app.spec)) this.#checkOneSource();
    const resources = selectedResources(app, selections);
    if (selections.length > 0 && resources.length === 0)
      cli.fatal(`No matching app resources found for resource filter: ${this.#resources.join(', ')}`);
    const manifests = flags.local === '' ? [] : await this.#localManifests(app);
    const request = { ...this.#request(name), resources, manifests };
    if (flags['preview-changes'] && !(await this.#preview(app, name, fullName, manifests))) return false;
    await appService(this.#client).sync(request, { signal: cli.signal });
    if (!flags.async) this.#checkResult(await this.#wait(fullName, selections), selections);
    return true;
  }

  /** Adds the resources that have one of the labels. */
  async #findByLabels(app: AppName): Promise<void> {
    const { revision, revisions, label } = this.#flags;
    const query = { ...app, revision, revisions, sourcePositions: [...this.#positions] };
    const { manifests = [] } = await this.#fatal(
      appService(this.#client).getManifests(query, { signal: this.#cli.signal }),
    );
    this.#cli.printLine(`The name of the app is  ${app.name}`);
    for (const object of objectsOf(manifests)) {
      const { group, kind } = gvkOf(object);
      const labels = new Map(Object.entries(labelsOf(object)));
      for (const [key, value] of this.#labels)
        if (labels.get(key) === value) this.#resources.push(`${group}:${kind}:${nameOf(object)}`);
    }
    if (this.#resources.length === 0)
      this.#cli.fatal(`No matching resources found for labels: [${label.join(' ')}]`);
  }

  async #fatal<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      return this.#cli.fatal(errorMessage(error));
    }
  }

  #checkOneSource(): void {
    const { revision, local } = this.#flags;
    if (revision !== '')
      this.#cli.fatal(
        'argocd cli does not work on multi-source app with --revision flag. Use --revisions and --source-positions instead.',
      );
    if (local !== '') this.#cli.fatal('argocd cli does not work on multi-source app with --local flag');
  }

  async #localManifests(app: Application): Promise<string[]> {
    const { local, 'local-repo-root': root, 'dry-run': isDryRun } = this.#flags;
    if (automation(app) !== 'off' && !isDryRun)
      this.#cli.fatal('Cannot use local sync when Automatic Sync Policy is enabled except with --dry-run');
    const settings = await this.#loadSettings();
    return loadLocalManifests(this.#cli, this.#client, app, { path: local, root, settings });
  }

  #loadSettings(): Promise<messages.Settings> {
    this.#settings ??= this.#client.service('cluster.SettingsService').get({}, { signal: this.#cli.signal });
    return this.#settings;
  }

  #request(name: AppName): messages.ApplicationSyncRequest {
    const cli = this.#cli;
    const flags = this.#flags;
    const { strategy, force } = flags;
    const items = [
      ...(flags.replace ? ['Replace=true'] : []),
      ...(flags['server-side'] ? ['ServerSideApply=true'] : []),
      ...(flags['apply-out-of-sync-only'] ? ['ApplyOutOfSyncOnly=true'] : []),
    ];
    const infos = Object.entries(parseLabels(flags.info)).map(([key, value]): Info => ({ name: key, value }));
    const settings = withoutEmpty({ force });
    const strategies = new Map<string, SyncStrategy>([
      ['apply', { apply: settings }],
      ['hook', { hook: settings }],
      ['', { hook: settings }],
    ]);
    const limit = Number(flags['retry-limit']);
    return {
      ...name,
      dryRun: flags['dry-run'],
      revision: flags.revision,
      prune: flags.prune,
      infos,
      ...(items.length > 0 && { syncOptions: { items } }),
      revisions: flags.revisions,
      sourcePositions: [...this.#positions],
      strategy: strategies.get(strategy) ?? cli.fatal(`Unknown sync strategy: '${strategy}'`),
      ...(limit !== 0 && {
        retryStrategy: {
          limit,
          ...withoutEmpty({ refresh: flags['retry-refresh'] }),
          backoff: {
            duration: durationToString(flags['retry-backoff-duration']),
            maxDuration: durationToString(flags['retry-backoff-max-duration']),
            factor: Number(flags['retry-backoff-factor']),
          },
        },
      }),
    };
  }

  /** Shows what the sync will change. False when that is nothing. */
  async #preview(app: Application, name: AppName, fullName: string, manifests: string[]): Promise<boolean> {
    const cli = this.#cli;
    const flags = this.#flags;
    const settings = await this.#loadSettings();
    const query = { applicationName: name.name, appNamespace: name.appNamespace };
    const { items = [] } = await appService(this.#client).managedResources(query, { signal: cli.signal });
    cli.printLine(
      `====== Previewing differences between live and desired state of application ${fullName} ======`,
    );
    const context = { app, name, settings, resources: items };
    const isDifferent = await printPreview(cli, this.#client, context, {
      localManifests: manifests,
      revision: flags.revision,
      revisions: flags.revisions,
      positions: this.#positions,
      isServerSide: wantsServerSideDiff(app),
      jqTimeout: flags['ignore-normalizer-jq-execution-timeout'],
      concurrency: flags['server-side-diff-concurrency'],
      maxBatchKb: flags['server-side-diff-max-batch-kb'],
    });
    if (!isDifferent) {
      cli.printLine('====== No Differences found ======');
      return false;
    }
    const question = `Please review changes to application ${fullName} shown above. Do you want to continue the sync process? (y/n): `;
    if (!flags.assumeYes && !(await cli.prompt.confirm(question))) cli.exit(0);
    return true;
  }

  #wait(fullName: string, selections: readonly Selection[]): Promise<WaitResult> {
    const { timeout, output } = this.#flags;
    const options = { conditions: { operation: true }, selections, timeout: Number(timeout), output };
    return waitForApp(this.#cli, this.#client, fullName, options);
  }

  #checkResult({ app, operation }: WaitResult, selections: readonly Selection[]): void {
    if (this.#flags['dry-run']) return;
    const { phase = '', syncResult } = operation ?? {};
    if (phase !== 'Succeeded') this.#cli.fatal(`Operation has completed with phase: ${phase}`);
    if (selections.length > 0 || app?.status?.sync?.status === 'Synced') return;
    const skipped = (syncResult?.resources ?? []).filter(({ status }) => status === 'PruneSkipped');
    if (skipped.length > 0) this.#cli.fatal(`${skipped.length} resources require pruning`);
  }
}

/** `argocd app rollback` */
export const rollbackCommand = command({
  use: 'rollback APPNAME [ID]',
  short:
    'Rollback application to a previous deployed version by History ID, omitted will Rollback to the previous version',
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Rollback application in namespace' }),
    output: text({
      short: 'o',
      usage: 'Output format. One of: json|yaml|wide|tree|tree=detailed',
      default: 'wide',
    }),
    prune: bool({ usage: 'Allow deleting unexpected resources' }),
    timeout: uint({ usage: 'Time out after this many seconds' }),
  },
  run: async (cli, args, flags) => {
    const [argument, id] = args;
    if (argument === undefined) return cli.exitWithHelp();
    const name = appNameOf(argument, flags['app-namespace']);
    const wanted = id === undefined ? -1 : parseNumber(id);
    const client = await cli.connect();
    const app = await getApp(cli, client, name);
    const request = { ...name, id: deploymentOf(app, wanted).id, prune: flags.prune };
    await appService(client).rollback(request, { signal: cli.signal });
    await waitForApp(cli, client, qualifiedName(app), {
      conditions: { operation: true },
      selections: [],
      timeout: Number(flags.timeout),
      output: flags.output,
    });
  },
});

/** Finds a deployment; -1 means the one before the last. */
function deploymentOf(app: Application, id: number): RevisionHistory {
  const history = app.status?.history ?? [];
  const { name } = app.metadata;
  const found = id === -1 ? history.at(-2) : history.find((item) => item.id === id);
  if (found !== undefined) return found;
  throw new ArgoError(
    'NOT_FOUND',
    id === -1
      ? `application '${name}' should have at least two successful deployments`
      : `application '${name}' does not have deployment id '${id}' in history`,
  );
}
