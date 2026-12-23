/** Turns flags into applications. */
import type { Application, ApplicationSource, ApplicationSpec, SyncPolicy } from '../../../api/types.ts';
import { drySourceOf, hasMultipleSources, syncSourceOf } from '../../../application/index.ts';
import { ArgoError, errorMessage } from '../../../errors.ts';
import { durationToString } from '../../../gotemplate/time.ts';
import { withoutEmpty } from '../../../json/index.ts';
import { splitYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import { parseLabels, splitPair } from '../../labels.ts';
import { parseManifest } from '../../manifest.ts';
import { readFileOrUrl, readInput } from '../../remote-file.ts';
import { type AppOptions, appFlags } from './flags.ts';
import { addHelmParameters, applySourceFlags, givenFlags, hydratorFromFlags } from './source-options.ts';

/** Splits `namespace/name`. The namespace is empty when there is none. */
export function splitAppName(text: string): { name: string; namespace: string } {
  const at = text.indexOf('/');
  return at < 0 ? { name: text, namespace: '' } : { name: text.slice(at + 1), namespace: text.slice(0, at) };
}

/**
 * Changes a spec as the flags on the command line say. With several sources, the one at `position` (counted from 1)
 * changes. Returns how many flags there are.
 */
export async function applySpecFlags(cli: Cli, spec: ApplicationSpec, position = 0): Promise<number> {
  const hydrator = hydratorFromFlags(cli, spec.sourceHydrator);
  if (hydrator !== undefined) spec.sourceHydrator = hydrator;
  else await changeSource(cli, spec, position);
  const options = cli.valuesOf(appFlags);
  if (cli.isSet('revision-history-limit')) spec.revisionHistoryLimit = options['revision-history-limit'];
  if (cli.isSet('project')) spec.project = options.project;
  for (const [name, field] of DESTINATION)
    if (cli.isSet(name)) spec.destination = { ...spec.destination, [field]: options[name] };
  changeSyncPolicy(cli, spec, options);
  return givenFlags(cli).length;
}

const DESTINATION = [
  ['dest-name', 'name'],
  ['dest-server', 'server'],
  ['dest-namespace', 'namespace'],
] as const;

async function changeSource(cli: Cli, spec: ApplicationSpec, position: number): Promise<void> {
  const source = sourceAt(spec, position) ?? { repoURL: '' };
  await applySourceFlags(cli, source);
  if (!hasMultipleSources(spec)) spec.source = source;
}

/** The source at a position, counted from 1. It does not matter when there is one source only. */
export function sourceAt(spec: ApplicationSpec, position: number): ApplicationSource | undefined {
  const { sourceHydrator: hydrator } = spec;
  if (hydrator) return position > 0 ? syncSourceOf(hydrator) : drySourceOf(hydrator);
  return hasMultipleSources(spec) ? spec.sources?.[Math.max(position, 1) - 1] : spec.source;
}

const isEmptyPolicy = (policy: SyncPolicy | undefined): boolean =>
  !policy?.automated &&
  (policy?.syncOptions ?? []).length === 0 &&
  !policy?.retry &&
  !policy?.managedNamespaceMetadata;

/** The flags in the order in which the original looks at them. */
function changeSyncPolicy(cli: Cli, spec: ApplicationSpec, options: AppOptions): void {
  const policy: SyncPolicy = { ...spec.syncPolicy };
  if (cli.isSet('sync-option'))
    policy.syncOptions = changedOptions(policy.syncOptions, options['sync-option']);
  if (cli.isSet('sync-policy')) changeAutomation(cli, policy, options['sync-policy']);
  if (cli.isSet('sync-retry-limit')) changeRetry(cli, policy, options);
  if (cli.isSet('sync-retry-refresh'))
    policy.retry = { ...policy.retry, refresh: options['sync-retry-refresh'] };
  for (const [name, field] of AUTOMATION)
    if (cli.isSet(name))
      policy.automated = { ...(policy.automated ?? { enabled: false }), [field]: options[name] };
  if (isEmptyPolicy(policy)) delete spec.syncPolicy;
  else spec.syncPolicy = policy;
}

const AUTOMATION = [
  ['auto-prune', 'prune'],
  ['self-heal', 'selfHeal'],
  ['allow-empty', 'allowEmpty'],
] as const;

function changedOptions(current: readonly string[] = [], changes: readonly string[]): string[] {
  let options = [...current];
  for (const change of changes) {
    const option = change.replace(/^!/, '');
    const index = options.indexOf(option);
    if (change.startsWith('!')) options = options.filter((_, other) => other !== index);
    else if (index < 0) options.push(option);
  }
  return options;
}

function changeAutomation(cli: Cli, policy: SyncPolicy, wanted: string): void {
  if (wanted === 'none' || wanted === 'manual') delete policy.automated;
  else if (['automated', 'automatic', 'auto'].includes(wanted)) policy.automated = {};
  else cli.fatal(`Invalid sync-policy: ${wanted}`);
}

function changeRetry(cli: Cli, policy: SyncPolicy, options: AppOptions): void {
  const limit = Number(options['sync-retry-limit']);
  if (limit < 0) cli.fatal(`Invalid sync-retry-limit [${limit}]`);
  if (limit === 0) {
    delete policy.retry;
    return;
  }
  policy.retry = {
    limit,
    backoff: {
      duration: durationToString(options['sync-retry-backoff-duration']),
      maxDuration: durationToString(options['sync-retry-backoff-max-duration']),
      factor: Number(options['sync-retry-backoff-factor']),
    },
    ...(options['sync-retry-refresh'] && { refresh: true }),
  };
}

/** Sets parameters `name=value` of an application that uses Helm. */
export function setParameters(cli: Cli, app: Application, parameters: readonly string[], position = 1): void {
  const [first] = parameters;
  if (first === undefined) return;
  const source = sourceAt(app.spec, position);
  const type = explicitType(source) ?? (app.status?.sourceType || (first.includes('=') ? 'Helm' : ''));
  if (source === undefined || type !== 'Helm')
    cli.fatal('Parameters can only be set against Helm applications');
  for (const parameter of parameters)
    if (parameter.includes('=')) addHelmParameters(source, [parameter]);
    else cli.log.error(`expected helm parameter of the form param=value but received: ${parameter}`);
}

/** The tool that a source has settings for. */
function explicitType(source: ApplicationSource | undefined): string | undefined {
  const types = { kustomize: 'Kustomize', helm: 'Helm', directory: 'Directory', plugin: 'Plugin' } as const;
  const names = Object.keys(types) as (keyof typeof types)[];
  const found = names.filter((name) => source?.[name] !== undefined);
  const [only] = found;
  return found.length === 1 && only !== undefined ? types[only] : undefined;
}

/** What an application is made from besides its flags. */
export interface AppInput {
  /** A path, a URL, or `-` for standard input. */
  readonly file: string;
  /** From the flag `--name`. */
  readonly name: string;
  readonly labels: readonly string[];
  readonly annotations: readonly string[];
  /** The arguments of the command. */
  readonly args: readonly string[];
}

const API_VERSION = 'argoproj.io/v1alpha1';

/** Makes applications from a file, or one from the flags. */
export async function constructApps(cli: Cli, input: AppInput): Promise<Application[]> {
  if (input.file === '-') {
    const text = await readInput(cli);
    return parseApps(text, 'unable to read manifest from stdin: ');
  }
  if (input.file !== '') return appsFromFile(cli, input);
  const [argument] = input.args;
  const isNamed = input.args.length === 1 && argument !== undefined;
  if (isNamed && input.name !== '' && input.name !== argument)
    throw invalid(`--name argument '${input.name}' does not match app name ${argument}`);
  const { name, namespace } = splitAppName(isNamed ? argument : input.name);
  const app: Application = {
    apiVersion: API_VERSION,
    kind: 'Application',
    metadata: { name, ...withoutEmpty({ namespace }) },
    spec: { destination: {}, project: '' },
  };
  await applyFlags(cli, app, input);
  return [app];
}

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

async function appsFromFile(cli: Cli, input: AppInput): Promise<Application[]> {
  const apps = parseApps(await readFileOrUrl(cli, input.file));
  const [argument] = input.args;
  for (const app of apps) {
    const { metadata } = app;
    if (input.args.length === 1 && argument !== metadata.name)
      throw invalid(`app name '${argument}' does not match app spec metadata.name '${metadata.name ?? ''}'`);
    if (input.name !== '') metadata.name = input.name;
    if (!metadata.name) throw invalid('app.Name is empty. --name argument can be used to provide app.Name');
    await applyFlags(cli, app, input);
  }
  return apps;
}

async function applyFlags(cli: Cli, app: Application, input: AppInput): Promise<void> {
  // Flags cannot say which of several sources they are for.
  if (!hasMultipleSources(app.spec)) {
    await applySpecFlags(cli, app.spec);
    setParameters(cli, app, cli.valuesOf(appFlags).parameter);
  }
  const { metadata } = app;
  const labels = { ...metadata.labels, ...parseLabels(input.labels) };
  if (Object.keys(labels).length > 0) metadata.labels = labels;
  const annotations = input.annotations.map(splitPair).map(([name, value = '']) => [name, value]);
  if (annotations.length > 0)
    metadata.annotations = { ...metadata.annotations, ...Object.fromEntries(annotations) };
}

/** Reads the applications in a YAML or JSON text. */
export function parseApps(text: string, prefix = ''): Application[] {
  try {
    return splitYaml(text).map((part) => parseManifest('v1alpha1.Application', part));
  } catch (error) {
    throw invalid(prefix + errorMessage(error));
  }
}
