/** Prints what is known about an application. */
import type {
  Application,
  ApplicationSource,
  ApplicationSourceHelm,
  InlineSyncWindow,
  OperationState,
} from '../../../api/types.ts';
import {
  hasMultipleSources,
  projectOf,
  qualifiedName,
  sourceOf,
  sourcesOf,
} from '../../../application/index.ts';
import { isCommitSha, isTruncatedCommitSha } from '../../../git/revision.ts';
import { durationToString } from '../../../gotemplate/time.ts';
import { activeWindows, canSync, inactiveAllowWindows } from '../../../project/sync-windows.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { field } from '../../output.ts';
import { timeText } from '../../time.ts';
import { resourceStates } from './resource-states.ts';
import { sourceAt } from './spec-options.ts';

/** The cluster of an application: its URL, or its name when there is none. */
export const clusterOf = ({ spec: { destination } }: Application): string =>
  destination.server || destination.name || '';

/** The page of an application in the UI. */
export async function appUrl(cli: Cli, client: ApiClient, name: string): Promise<string> {
  const { url } = await client.service('cluster.SettingsService').get({}, { signal: cli.signal });
  if (url) return `${url}/applications/${name}`;
  const { address, isPlainText } = client.target;
  if (isPlainText) return `http://${address}/applications/${name}`;
  return `https://${address.replace(/:443$/, '')}/applications/${name}`;
}

/** Everything that `app get` shows above the resources. */
export interface HeaderOptions {
  readonly url: string;
  readonly windows: readonly InlineSyncWindow[];
  readonly showOperation: boolean;
  readonly showParameters: boolean;
  /** Position of the source whose parameters are shown. */
  readonly position: number;
}

/** Prints an application without its resources. */
export function printHeader(cli: Cli, app: Application, options: HeaderOptions): void {
  printSummary(cli, app, options.url, options.windows);
  const { conditions = [], operationState } = app.status ?? {};
  if (conditions.length > 0) {
    cli.printLine();
    cli.printTable([
      'CONDITION\tMESSAGE\tLAST TRANSITION',
      ...conditions.map(
        ({ type, message, lastTransitionTime }) =>
          `${type}\t${message}\t${timeText(lastTransitionTime, cli.env)}`,
      ),
    ]);
    cli.printLine();
  }
  if (options.showOperation && operationState !== undefined) {
    cli.printLine();
    printOperation(cli, operationState);
  }
  if (options.showParameters) printParameters(cli, app, options.position);
}

/** Prints the application's settings and state, one below the other. */
export function printSummary(
  cli: Cli,
  app: Application,
  url: string,
  windows: readonly InlineSyncWindow[],
): void {
  const { spec, status } = app;
  const { targetRevision = '' } = sourceOf(spec);
  const print = (name: string, value = ''): void => cli.printLine(field(name, value));
  print('Name:', qualifiedName(app));
  print('Project:', projectOf(app));
  print('Server:', clusterOf(app));
  print('Namespace:', spec.destination.namespace);
  print('URL:', url);
  cli.printLine(hasMultipleSources(spec) ? 'Sources:' : 'Source:');
  for (const source of sourcesOf(spec)) printSource(cli, source);
  print('SyncWindow:', windowStatus(windows));
  if (windows.length > 0)
    print(
      'Assigned Windows:',
      windows
        .map(({ kind = '', schedule = '', duration = '' }) => `${kind}:${schedule}:${duration}`)
        .join(','),
    );
  print('Sync Policy:', { off: 'Manual', on: 'Automated', prune: 'Automated (Prune)' }[automation(app)]);
  print('Sync Status:', syncStatusText(status?.sync, targetRevision));
  print('Health Status:', status?.health?.status);
}

/** Whether an application is synced without a user, and may delete resources then. */
export function automation({ spec: { syncPolicy } }: Application): 'off' | 'on' | 'prune' {
  const automated = syncPolicy?.automated;
  if (automated === undefined || automated.enabled === false) return 'off';
  return automated.prune === true ? 'prune' : 'on';
}

function syncStatusText(
  { status = '', revision = '' }: { status?: string; revision?: string } = {},
  target: string,
): string {
  const words: Readonly<Record<string, string>> = { Synced: ' to ', OutOfSync: ' from ' };
  const word = words[status];
  const isFixed = isCommitSha(target) || isTruncatedCommitSha(target);
  const commit = !isFixed && revision.length > 7 ? ` (${revision.slice(0, 7)})` : '';
  return `${status}${word === undefined ? '' : `${word}${target}`}${commit}`;
}

/** Prints where manifests come from. */
export function printSource(cli: Cli, source: ApplicationSource): void {
  cli.printLine(field('- Repo:', source.repoURL));
  cli.printLine(field('  Target:', source.targetRevision ?? ''));
  const print = (name: string, value = ''): void => {
    if (value !== '') cli.printLine(field(name, value));
  };
  print('  Path:', source.path);
  print('  Ref:', source.ref);
  print('  Helm Values:', source.helm?.valueFiles?.join(','));
  print('  Name Prefix:', source.kustomize?.namePrefix);
}

function windowStatus(windows: readonly InlineSyncWindow[]): string {
  if (windows.length === 0) return 'Sync Allowed';
  const active = orNothing(() => activeWindows(windows));
  const isAllowed = active.some(({ kind }) => kind !== 'deny');
  const isDenied = active.some(({ kind }) => kind === 'deny');
  if (!isDenied && (isAllowed || orNothing(() => inactiveAllowWindows(windows)).length === 0))
    return 'Sync Allowed';
  try {
    return canSync(windows, { isManual: true }) ? 'Manual Allowed' : 'Sync Denied';
  } catch {
    return 'Sync Denied';
  }
}

/** Windows that cannot be read do not count. */
function orNothing(find: () => InlineSyncWindow[]): InlineSyncWindow[] {
  try {
    return find();
  } catch {
    return [];
  }
}

/** Prints the last or the running operation. */
export function printOperation(cli: Cli, state: OperationState): void {
  const { syncResult, phase, startedAt, finishedAt, message = '' } = state;
  const print = (name: string, value: string): void => cli.printLine(field(name, value));
  if (syncResult) {
    const { sources, revisions, revision = '' } = syncResult;
    print('Operation:', 'Sync');
    print('Sync Revision:', sources && revisions ? revisions.join(', ') : revision);
  }
  print('Phase:', phase);
  print('Start:', timeText(startedAt, cli.env));
  print('Finished:', timeText(finishedAt, cli.env));
  const seconds = (time: string | undefined): number =>
    Math.floor((time === undefined ? Date.now() : Date.parse(time)) / 1000);
  print('Duration:', durationToString(BigInt(seconds(finishedAt) - seconds(startedAt)) * 1_000_000_000n));
  if (message !== '') print('Message:', message);
}

const LONGEST_VALUE = 80;

function printParameters(cli: Cli, app: Application, position: number): void {
  const helm = sourceAt(app.spec, hasMultipleSources(app.spec) ? position : 1)?.helm;
  if (helm !== undefined) printHelmParameters(cli, helm);
}

/** Prints the values that are set for a Helm chart. */
export function printHelmParameters(cli: Cli, helm: ApplicationSourceHelm | undefined): void {
  cli.printLine();
  if (helm === undefined) return;
  cli.printLine();
  cli.printTable([
    'NAME\tVALUE',
    ...(helm.parameters ?? []).map(({ name = '', value = '' }) => `${name}\t${shortened(value)}`),
  ]);
}

function shortened(text: string): string {
  const characters = [...text];
  return characters.length > LONGEST_VALUE ? `${characters.slice(0, LONGEST_VALUE - 3).join('')}...` : text;
}

/** Prints the table of all resources, after an empty line. */
export function printResourceTable(cli: Cli, app: Application): void {
  if (!app.status?.resources?.length) return;
  cli.printLine();
  cli.printTable([
    'GROUP\tKIND\tNAMESPACE\tNAME\tSTATUS\tHEALTH\tHOOK\tMESSAGE',
    ...resourceStates(app).map(
      ({ group, kind, namespace, name, status, health, hook, message }) =>
        `${group}\t${kind}\t${namespace}\t${name}\t${status}\t${health}\t${hook}\t${message}`,
    ),
  ]);
}
