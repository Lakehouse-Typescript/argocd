/** Waits until an application is in a wanted state. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { Application, OperationState } from '../../../api/types.ts';
import { qualifiedName } from '../../../application/index.ts';
import { quote } from '../../../gotemplate/strconv.ts';
import { equalJson } from '../../../json/index.ts';
import type { Cli } from '../../cli.ts';
import { type ApiClient, watchForever } from '../../client.ts';
import { FatalError, GENERIC_ERROR } from '../../exit.ts';
import { printResource, typedJson, unknownFormat } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, text, texts, uint } from '../../parser/flags.ts';
import { localTime } from '../../time.ts';
import { type AppName, appNameOf, appService, getApp, withNamespace } from './common.ts';
import { appUrl, printOperation, printResourceTable, printSummary } from './details.ts';
import {
  parseSelections,
  type ResourceState,
  resourceStates,
  type Selection,
  stateKey,
} from './resource-states.ts';
import { printTree } from './tree.ts';

/** What to wait for. */
export interface WaitConditions {
  readonly sync?: boolean;
  readonly health?: boolean;
  readonly operation?: boolean;
  readonly suspended?: boolean;
  readonly degraded?: boolean;
  readonly delete?: boolean;
  readonly hydrated?: boolean;
}

/** How to wait. */
export interface WaitOptions {
  readonly conditions: WaitConditions;
  /** Resources that must be in the state; without any, the application itself. */
  readonly selections: readonly Selection[];
  /** Seconds; 0 for no limit. */
  readonly timeout: number;
  readonly output: string;
}

/** The application when the conditions are met, and its operation at that moment. Both are missing after a deletion. */
export interface WaitResult {
  readonly app?: Application;
  readonly operation?: OperationState | undefined;
}

/** `argocd app wait` */
export const waitCommand = command({
  use: 'wait [APPNAME.. | -l selector]',
  short: 'Wait for an application to reach a synced and healthy state',
  example: `  # Wait for an app
  argocd app wait my-app

  # Wait for multiple apps
  argocd app wait my-app other-app

  # Wait for apps by resource
  # Resource should be formatted as GROUP:KIND:NAME. If no GROUP is specified then :KIND:NAME.
  argocd app wait my-app --resource :Service:my-service
  argocd app wait my-app --resource argoproj.io:Rollout:my-rollout
  argocd app wait my-app --resource '!apps:Deployment:my-service'
  argocd app wait my-app --resource apps:Deployment:my-service --resource :Service:my-service
  argocd app wait my-app --resource '!*:Service:*'
  # Specify namespace if the application has resources with the same name in different namespaces
  argocd app wait my-app --resource argoproj.io:Rollout:my-namespace/my-rollout

  # Wait for apps by label, in this example we waiting for apps that are children of another app (aka app-of-apps)
  argocd app wait -l app.kubernetes.io/instance=my-app
  argocd app wait -l app.kubernetes.io/instance!=my-app
  argocd app wait -l app.kubernetes.io/instance
  argocd app wait -l '!app.kubernetes.io/instance'
  argocd app wait -l 'app.kubernetes.io/instance notin (my-app,other-app)'`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only wait for an application  in namespace' }),
    degraded: bool({ usage: 'Wait for degraded' }),
    delete: bool({ usage: 'Wait for delete' }),
    health: bool({ usage: 'Wait for health' }),
    hydrated: bool({ usage: 'Wait for hydration operations' }),
    operation: bool({ usage: 'Wait for pending operations' }),
    output: text({
      short: 'o',
      usage: 'Output format. One of: json|yaml|wide|tree|tree=detailed',
      default: 'wide',
    }),
    resource: texts({
      usage:
        "Sync only specific resources as GROUP:KIND:NAME or !GROUP:KIND:NAME. Fields may be blank and '*' can be used. This option may be specified repeatedly",
    }),
    selector: text({
      short: 'l',
      usage:
        "Wait for apps by label. Supports '=', '==', '!=', in, notin, exists & not exists. Matching apps must satisfy all of the specified label constraints.",
    }),
    suspended: bool({ usage: 'Wait for suspended' }),
    sync: bool({ usage: 'Wait for sync' }),
    timeout: uint({ usage: 'Time out after this many seconds' }),
  },
  run: async (cli, args, flags) => {
    if (args.length === 0 && flags.selector === '') cli.exitWithHelp();
    const { sync, health, operation, suspended, degraded, delete: deletion, hydrated } = flags;
    const wanted = { sync, health, operation, suspended, degraded, delete: deletion, hydrated };
    const isAnything = Object.values(wanted).some(Boolean);
    const options = {
      conditions: isAnything ? wanted : { sync: true, health: true, operation: true },
      selections: parseSelections(flags.resource),
      timeout: Number(flags.timeout),
      output: flags.output,
    };
    const client = await cli.connect();
    const names = [...args];
    if (flags.selector !== '') {
      const { items } = await appService(client).list({ selector: flags.selector }, { signal: cli.signal });
      names.push(...(items ?? []).map(qualifiedName));
    }
    for (const name of names)
      await waitForApp(cli, client, withNamespace(name, flags['app-namespace']), options);
  },
});

/** Waits for one application and shows how its resources change. Throws when the time is up. */
export const waitForApp = (
  cli: Cli,
  client: ApiClient,
  name: string,
  options: WaitOptions,
): Promise<WaitResult> => new Wait(cli, client, name, options).run();

const HEADER = {
  group: 'GROUP',
  kind: 'KIND',
  namespace: 'NAMESPACE',
  name: 'NAME',
  status: 'STATUS',
  health: 'HEALTH',
  hook: 'HOOK',
  message: 'MESSAGE',
};

class Wait {
  readonly #cli: Cli;
  readonly #client: ApiClient;
  readonly #fullName: string;
  readonly #name: AppName;
  readonly #options: WaitOptions;
  /** False for formats that a program reads. */
  readonly #isVerbose: boolean;
  readonly #states = new Map<string, ResourceState>();
  /** Rows of the table that are printed with the next change. */
  #rows = [formatRow('TIMESTAMP', HEADER)];
  /** The application as it was seen last. */
  #app: Application | undefined;
  /** The state of the application is out of date after an operation, until it is refreshed. */
  #needsRefresh = false;
  #url = '';

  constructor(cli: Cli, client: ApiClient, name: string, options: WaitOptions) {
    this.#cli = cli;
    this.#client = client;
    this.#fullName = name;
    this.#name = appNameOf(name);
    this.#options = options;
    this.#isVerbose = options.output !== 'json' && options.output !== 'yaml';
  }

  async run(): Promise<WaitResult> {
    const { timeout } = this.#options;
    this.#url = await appUrl(this.#cli, this.#client, this.#fullName);
    const expired = new AbortController();
    const done = new AbortController();
    const timer =
      timeout > 0
        ? sleep(timeout * 1000, undefined, { signal: done.signal }).then(
            () => expired.abort(),
            () => {},
          )
        : undefined;
    try {
      const result = await this.#watch(AbortSignal.any([this.#cli.signal, expired.signal]));
      if (result !== undefined) return result;
    } finally {
      done.abort();
      await timer;
    }
    return this.#fail();
  }

  /** Returns nothing when it was stopped. */
  async #watch(signal: AbortSignal): Promise<WaitResult | undefined> {
    const { conditions } = this.#options;
    const app = await getApp(this.#cli, this.#client, this.#name);
    this.#app = app;
    if (conditions.delete !== true && this.#isReady(app)) return this.#finish(app);
    let { resourceVersion = '' } = app.metadata;
    const open = () => appService(this.#client).watch({ ...this.#name, resourceVersion }, { signal });
    for await (const { type, application } of watchForever(open, signal)) {
      resourceVersion = application.metadata.resourceVersion ?? '';
      if (conditions.delete === true && type === 'DELETED') {
        if (this.#isVerbose) this.#cli.printLine(`Application '${qualifiedName(application)}' deleted`);
        return {};
      }
      this.#app = application;
      const { operation } = application;
      if (operation !== undefined && operation.sync?.dryRun !== true) this.#needsRefresh = true;
      if (this.#isReady(application)) return this.#finish(application);
      await this.#showChanges(application);
    }
    return undefined;
  }

  async #finish(app: Application): Promise<WaitResult> {
    // A refresh can change the state of the operation, so the one that has met the conditions is kept.
    const operation = app.status?.operationState;
    return { app: await this.#printResult(app), operation };
  }

  /** The time is up, or the user has stopped the program. */
  async #fail(): Promise<never> {
    const { timeout } = this.#options;
    this.#needsRefresh = false;
    if (!this.#cli.signal.aborted) {
      if (this.#isVerbose) this.#cli.print('\nThis is the state of the app after wait timed out:\n');
      this.#app = await getApp(this.#cli, this.#client, this.#name);
      if (this.#isVerbose) this.#cli.print('\nThe command timed out waiting for the conditions to be met.\n');
    }
    if (this.#app !== undefined) await this.#printResult(this.#app);
    throw new FatalError(
      `timed out (${timeout}s) waiting for app ${quote(this.#fullName)} match desired state`,
      GENERIC_ERROR,
    );
  }

  #isReady(app: Application): boolean {
    const { conditions, selections } = this.#options;
    if (conditions.operation === true && isOperating(app)) return false;
    const { health, sync } = app.status ?? {};
    const states =
      selections.length > 0
        ? resourceStates(app, selections)
        : [{ health: health?.status ?? '', status: sync?.status ?? '' }];
    return states.every((state) => isMet(conditions, state, app));
  }

  async #showChanges(app: Application): Promise<void> {
    for (const state of mergedStates(app, this.#options.selections)) {
      const key = stateKey(state);
      const previous = this.#states.get(key);
      if (previous === undefined) this.#states.set(key, state);
      else {
        await this.#checkHealth(app, previous.health, state.health);
        if (!merge(previous, state)) continue;
      }
      this.#rows.push(formatRow(localTime(new Date(), this.#cli.env).format(TIMESTAMP), previous ?? state));
    }
    if (this.#isVerbose) this.#cli.printTable(this.#rows, { minWidth: 5 });
    this.#rows = [];
  }

  async #checkHealth(app: Application, before: string, now: string): Promise<void> {
    if (this.#options.conditions.health !== true || now !== 'Degraded') return;
    if (before === 'Unknown' || before === 'Degraded') return;
    await this.#printResult(app);
    throw new FatalError(
      `application '${this.#fullName}' health state has transitioned from ${before} to ${now}`,
      GENERIC_ERROR,
    );
  }

  /** Prints the application, after a refresh if that is needed. */
  async #printResult(seen: Application): Promise<Application> {
    const cli = this.#cli;
    const { output, conditions } = this.#options;
    const app = this.#needsRefresh
      ? await getApp(cli, this.#client, { ...this.#name, refresh: 'normal' })
      : seen;
    if (this.#isVerbose) {
      cli.printLine();
      printSummary(cli, app, this.#url, []);
      cli.printLine();
      const operation = app.status?.operationState;
      if (conditions.operation === true && operation !== undefined) printOperation(cli, operation);
    }
    if (output === 'json' || output === 'yaml')
      printResource(cli, typedJson('v1alpha1.Application', app), output);
    else if (output === 'wide' || output === '') printResourceTable(cli, app);
    else if (output === 'tree' || output === 'tree=detailed')
      await printTree(cli, this.#client, this.#name, output === 'tree=detailed');
    else throw unknownFormat(output);
    return app;
  }
}

const TIMESTAMP = '2006-01-02T15:04:05-07:00';

const formatRow = (time: string, state: ResourceState): string =>
  [
    time,
    state.group.padStart(5),
    state.kind.padStart(10),
    state.namespace.padStart(10),
    state.name.padStart(20),
    state.status.padStart(8),
    state.health.padStart(7),
    state.hook.padStart(10),
    state.message,
  ].join('\t');

/** One state for each resource. */
function mergedStates(app: Application, selections: readonly Selection[]): Iterable<ResourceState> {
  const states = new Map<string, ResourceState>();
  for (const state of resourceStates(app, selections)) {
    const other = states.get(stateKey(state));
    if (other === undefined) states.set(stateKey(state), state);
    else merge(other, state);
  }
  return states.values();
}

/** Takes over what is new. An empty text is not. Returns false when nothing has changed. */
function merge(state: ResourceState, next: ResourceState): boolean {
  let isChanged = false;
  for (const field of ['status', 'health', 'hook', 'message'] as const)
    if (next[field] !== '' && next[field] !== state[field]) {
      state[field] = next[field];
      isChanged = true;
    }
  return isChanged;
}

/** True while an operation runs, and after it until the controller has compared the application again. */
function isOperating({ operation, status }: Application): boolean {
  if (operation !== undefined) return true;
  const last = status?.operationState;
  if (last === undefined) return false;
  if (last.finishedAt === undefined) return true;
  if (last.operation.sync?.dryRun === true) return false;
  return !status?.reconciledAt || Date.parse(status.reconciledAt) < Date.parse(last.finishedAt);
}

function isMet(
  wanted: WaitConditions,
  { health, status }: Pick<ResourceState, 'health' | 'status'>,
  app: Application,
): boolean {
  if (wanted.delete === true) return false;
  const healths = [
    ...(wanted.health === true ? ['Healthy'] : []),
    ...(wanted.suspended === true ? ['Suspended'] : []),
    ...(wanted.degraded === true ? ['Degraded'] : []),
  ];
  return (
    (healths.length === 0 || healths.includes(health)) &&
    (wanted.sync !== true || status === 'Synced') &&
    (wanted.operation !== true || app.operation === undefined) &&
    (wanted.hydrated !== true || isHydrated(app))
  );
}

/** True when the last hydration was a success and nothing is left to hydrate. */
function isHydrated({ status }: Application): boolean {
  const { currentOperation: current, lastSuccessfulOperation: last } = status?.sourceHydrator ?? {};
  return (
    current?.phase === 'Hydrated' &&
    last !== undefined &&
    (current.drySHA ?? '') === (last.drySHA ?? '') &&
    equalJson(current.sourceHydrator, last.sourceHydrator)
  );
}
