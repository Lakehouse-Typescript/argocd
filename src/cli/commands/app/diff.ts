/** `argocd app diff`: compares the live objects of an application with the wanted ones. */
import type { Application, ResourceDiff } from '../../../api/types.ts';
import { COMPARE_OPTIONS_ANNOTATION, hasMultipleSources, instanceName } from '../../../application/index.ts';
import { mapConcurrent } from '../../../async.ts';
import { isAnyHook } from '../../../controller/hooks.ts';
import { type StateDiff, stateDiffs } from '../../../controller/state-diff.ts';
import { compareStrings, stringifyJson } from '../../../json/index.ts';
import {
  gvkOf,
  type KubernetesObject,
  keyText,
  type ResourceKey,
  resourceKeyOf,
  withNamespace,
} from '../../../kube/types.ts';
import type { messages } from '../../../rpc/index.ts';
import { annotationValues } from '../../../sync/annotations.ts';
import { setAppInstance } from '../../../tracking/index.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { showDifference } from '../../editor.ts';
import { GENERIC_ERROR } from '../../exit.ts';
import { command } from '../../parser/command.ts';
import { bool, duration, int, int64s, text, texts } from '../../parser/flags.ts';
import {
  type AppName,
  appNameOf,
  appService,
  checkRevisions,
  getApp,
  positionOf,
  type SourceRevisions,
} from './common.ts';
import { loadLocalManifests, sendLocalFiles, withoutSecrets } from './local.ts';
import { isSecret, objectOf, objectsOf } from './objects.ts';
import { overridesOf } from './overrides.ts';

/** A resource on both sides; one of them can be missing. */
interface Pair {
  readonly key: ResourceKey;
  readonly live: KubernetesObject | undefined;
  readonly target: KubernetesObject | undefined;
}

/** An application and what the server knows about it. */
export interface DiffContext {
  readonly app: Application;
  readonly name: AppName;
  readonly settings: messages.Settings;
  readonly resources: readonly ResourceDiff[];
}

/** How to compare. */
export interface DiffOptions {
  /** Lets the server compare. */
  readonly isServerSide: boolean;
  /** Longest time for one jq expression that chooses fields to ignore, in nanoseconds. */
  readonly jqTimeout: bigint;
  /** Requests to the server at the same time; less than 0 for no limit. */
  readonly concurrency: number;
  /** Size of one request to the server. */
  readonly maxBatchKb: number;
  /** Secrets of local files cannot be compared. */
  readonly withoutSecrets?: boolean;
}

/** What `app sync` shows before a sync. */
export interface PreviewOptions extends DiffOptions {
  readonly localManifests: readonly string[];
  readonly revision: string;
  readonly revisions: readonly string[];
  readonly positions: readonly number[];
}

/** True when an application lets the server compare it. */
export const wantsServerSideDiff = ({ metadata }: Application): boolean =>
  annotationValues({ metadata }, COMPARE_OPTIONS_ANNOTATION).includes('ServerSideDiff=true');

/** Shows how a sync would change an application. False when there is no difference. */
export async function printPreview(
  cli: Cli,
  client: ApiClient,
  context: DiffContext,
  options: PreviewOptions,
): Promise<boolean> {
  const { localManifests, revision, revisions, positions } = options;
  if (localManifests.length > 0) {
    const targets = objectsOf(localManifests);
    return printDifferences(cli, client, context, targets, { ...options, withoutSecrets: true });
  }
  const targets =
    revisions.length > 0
      ? await targetsAt(cli, client, context.name, { revisions, positions })
      : revision !== ''
        ? await targetsAt(cli, client, context.name, { revision })
        : currentTargets(context);
  return printDifferences(cli, client, context, targets, options);
}

const currentTargets = ({ resources }: DiffContext): KubernetesObject[] =>
  objectsOf(resources.map(({ targetState }) => targetState));

/** Gets the wanted objects at other revisions. */
async function targetsAt(
  cli: Cli,
  client: ApiClient,
  name: AppName,
  { revision, revisions, positions }: { revision?: string } & Partial<SourceRevisions>,
  noCache = false,
): Promise<KubernetesObject[]> {
  const query = {
    ...name,
    noCache,
    ...(revision !== undefined && { revision }),
    ...(revisions !== undefined && { revisions: [...revisions] }),
    ...(positions !== undefined && { sourcePositions: [...positions] }),
  };
  const { manifests = [] } = await appService(client).getManifests(query, { signal: cli.signal });
  return objectsOf(manifests);
}

/** Compares and prints what is different, resource by resource. False when nothing is. */
async function printDifferences(
  cli: Cli,
  client: ApiClient,
  context: DiffContext,
  targets: readonly KubernetesObject[],
  options: DiffOptions,
): Promise<boolean> {
  const pairs = pairsOf(cli, context, targets, options.withoutSecrets === true);
  const diffs = options.isServerSide
    ? await compareOnServer(cli, client, context, pairs, options)
    : await compareHere(cli, context, pairs, options);
  const changed = diffs.flatMap((diff) => changeOf(diff) ?? []);
  changed.sort((a, b) => compareStrings(keyText(a.key), keyText(b.key)));
  for (const { key, live, target } of changed) {
    cli.printLine(`\n===== ${key.group}/${key.kind} ${key.namespace}/${key.name} ======`);
    await showDifference(cli, key.name, live, target);
  }
  return changed.length > 0;
}

/** Puts the live and the wanted objects together. Hooks are not compared. */
function pairsOf(
  cli: Cli,
  context: DiffContext,
  targets: readonly KubernetesObject[],
  isWithoutSecrets: boolean,
): Pair[] {
  const live = context.resources
    .filter((resource) => !isWithoutSecrets || !isSecret(resource))
    .map(({ normalizedLiveState }) => normalizedLiveState);
  const liveByKey = byKey(objectsOf(live));
  const targetByKey = byKey(normalizedTargets(cli, context, targets));
  return [...new Map([...liveByKey, ...targetByKey]).entries()].map(([text, object]) => ({
    key: resourceKeyOf(object),
    live: liveByKey.get(text),
    target: targetByKey.get(text),
  }));
}

const byKey = (objects: readonly KubernetesObject[]): Map<string, KubernetesObject> =>
  new Map(
    objects.filter((object) => !isAnyHook(object)).map((object) => [keyText(resourceKeyOf(object)), object]),
  );

/** Sets the namespaces as a sync does, and leaves out objects that come again later. */
function normalizedTargets(
  cli: Cli,
  { app, resources, settings }: DiffContext,
  targets: readonly KubernetesObject[],
): KubernetesObject[] {
  const namespaced = new Map(
    resources.map(({ group = '', kind = '', namespace }) => [`${group}/${kind}`, Boolean(namespace)]),
  );
  const { namespace = '' } = app.spec.destination;
  const tracking = {
    labelKey: settings.appLabelKey ?? '',
    appName: instanceName(app, settings.controllerNamespace ?? ''),
    namespace,
    trackingMethod: settings.trackingMethod ?? '',
    installationId: settings.installationID ?? '',
  };
  const counts = new Map<string, { key: ResourceKey; object: KubernetesObject; count: number }>();
  targets.forEach((target, index) => {
    const { group, kind } = gvkOf(target);
    const current = target.metadata?.namespace ?? '';
    // Like in the original, a kind that the application does not have yet counts as one without namespaces.
    const wanted = namespaced.get(`${group}/${kind}`) === true ? current || namespace : '';
    const object = wanted === current ? target : setAppInstance(withNamespace(target, wanted), tracking);
    const key = resourceKeyOf(object);
    const { generateName } = object.metadata ?? {};
    if (key.name === '' && generateName) key.name = `${generateName}${index}`;
    counts.set(keyText(key), { key, object, count: (counts.get(keyText(key))?.count ?? 0) + 1 });
  });
  for (const [text, { count }] of counts)
    if (count > 1)
      cli.log.warn(
        `RepeatedResourceWarning: Resource ${text} appeared ${count} times among application resources.`,
      );
  return [...counts.values()].map(({ object }) => object);
}

const compareHere = (
  cli: Cli,
  { app, settings }: DiffContext,
  pairs: readonly Pair[],
  { jqTimeout }: DiffOptions,
): Promise<StateDiff[]> =>
  stateDiffs(pairs, {
    ignoreDifferences: app.spec.ignoreDifferences ?? [],
    overrides: overridesOf(settings),
    ignoreAggregatedRoles: false,
    appLabelKey: settings.appLabelKey ?? '',
    trackingMethod: settings.trackingMethod ?? '',
    jqTimeoutMs: Number(jqTimeout) / 1e6,
    logger: cli.log,
    signal: cli.signal,
  });

async function compareOnServer(
  cli: Cli,
  client: ApiClient,
  { app, name }: DiffContext,
  pairs: readonly Pair[],
  { concurrency, maxBatchKb }: DiffOptions,
): Promise<StateDiff[]> {
  const items = pairs.map(({ key, live, target }) => ({
    live: { ...key, ...(live && { liveState: stringifyJson(live) }) },
    target: target === undefined ? '' : stringifyJson(target),
  }));
  const batches = batchesOf(items, maxBatchKb * 1024, (item) =>
    Buffer.byteLength((item.live.liveState ?? '') + item.target),
  );
  const compare = async (batch: typeof items): Promise<StateDiff[]> => {
    const query = {
      appName: name.name,
      appNamespace: name.appNamespace,
      project: app.spec.project,
      liveResources: batch.map(({ live }) => live),
      targetManifests: batch.map(({ target }) => target),
    };
    const answer = await appService(client).serverSideDiff(query, { signal: cli.signal });
    return (answer.items ?? []).map(({ modified = false, liveState = '', targetState = '' }) => ({
      modified,
      normalizedLive: liveState,
      predictedLive: targetState,
    }));
  };
  const limit = concurrency < 0 ? Math.max(batches.length, 1) : concurrency;
  return (await mapConcurrent(batches, limit, compare)).flat();
}

/** Splits a list so that every part is at most `maxSize` large, unless a single item is larger. */
function batchesOf<T>(items: readonly T[], maxSize: number, sizeOf: (item: T) => number): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let size = 0;
  for (const item of items) {
    const itemSize = sizeOf(item);
    if (batch.length === 0 || size + itemSize > maxSize) {
      batch = [];
      size = 0;
      batches.push(batch);
    }
    batch.push(item);
    size += itemSize;
  }
  return batches;
}

/** The two sides of a resource that a sync changes, creates or deletes. */
function changeOf({ modified, normalizedLive, predictedLive }: StateDiff): Pair | undefined {
  const [live, target] = [objectOf(normalizedLive), objectOf(predictedLive)];
  const object = live ?? target;
  if (object === undefined || (!modified && live !== undefined && target !== undefined)) return undefined;
  return { key: resourceKeyOf(object), live, target };
}

/** `argocd app diff` */
export const diffCommand = command({
  use: 'diff APPNAME',
  short: 'Perform a diff against the target and live state.',
  long: `Perform a diff against the target and live state.
Uses 'diff' to render the difference. KUBECTL_EXTERNAL_DIFF environment variable can be used to select your own diff tool.
Returns the following exit codes: 2 on general errors, 1 when a diff is found, and 0 when no diff is found
Kubernetes Secrets are ignored from this diff.`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only render the difference in namespace' }),
    'diff-exit-code': int({
      usage:
        'Return specified exit code when there is a diff. Typical error code is 20 but use another exit code if you want to differentiate from the generic exit code (20) returned by all CLI commands.',
      default: 1,
    }),
    'exit-code': bool({
      usage:
        'Return non-zero exit code when there is a diff. May also return non-zero exit code if there is an error.',
      default: true,
    }),
    'hard-refresh': bool({ usage: 'Refresh application data as well as target manifests cache' }),
    'ignore-normalizer-jq-execution-timeout': duration({
      usage: 'Set ignore normalizer JQ execution timeout',
      default: 1_000_000_000n,
    }),
    local: text({ usage: 'Compare live app to a local manifests' }),
    'local-include': texts({
      usage: `Used with --server-side-generate, specify patterns of filenames to send. Patterns without a path separator match on the filename only (at any depth); patterns containing '/' match on the relative path and support '**' to span multiple directories (e.g. "charts/**" includes all files under charts/). NOTE: Kustomize apps that use configMapGenerator or secretGenerator with non-YAML source files (e.g. *.env, *.properties) must add those patterns explicitly via --local-include.`,
      default: ['*.yaml', '*.yml', '*.json', '*.tpl', 'Chart.lock'],
    }),
    'local-repo-root': text({
      usage: 'Path to the repository root. Used together with --local allows setting the repository root',
      default: '/',
    }),
    refresh: bool({ usage: 'Refresh application data when retrieving' }),
    revision: text({ usage: 'Compare live app to a particular revision' }),
    revisions: texts({
      usage: 'Show manifests at specific revisions for source position in source-positions',
    }),
    'server-side-diff': bool({
      usage:
        'Use server-side diff to calculate the diff. This will default to true if the ServerSideDiff annotation is set on the application.',
    }),
    'server-side-diff-concurrency': int({
      usage:
        'Max concurrent batches for server-side diff. -1 = unlimited, 1 = sequential, 2+ = concurrent (0 = invalid)',
      default: -1,
    }),
    'server-side-diff-max-batch-kb': int({
      usage: 'Max batch size in KB for server-side diff. Smaller values are safer for proxies',
      default: 250,
    }),
    'server-side-generate': bool({
      usage: 'Used with --local, this will send your manifests to the server for diffing',
    }),
    'source-names': texts({ usage: 'List of source names. Default is an empty array.' }),
    'source-positions': int64s({
      usage: 'List of source positions. Default is empty array. Counting start at 1.',
    }),
  },
  run: async (cli, args, flags) => {
    const [argument] = args;
    if (args.length !== 1 || argument === undefined) return cli.exitWithHelp(2);
    const { revision, revisions, local, 'source-names': names } = flags;
    const { 'server-side-generate': isGeneratedThere, 'server-side-diff-concurrency': concurrency } = flags;
    const positions = flags['source-positions'].map(Number);
    checkRevisions(cli, { revisions, positions, names }, GENERIC_ERROR);
    if (concurrency === 0)
      cli.fatal(
        'invalid value for --server-side-diff-concurrency: 0 is not allowed (use -1 for unlimited, or a positive number to limit concurrency)',
        GENERIC_ERROR,
      );
    const client = await cli.connect();
    const name = appNameOf(argument, flags['app-namespace']);
    const refresh = flags['hard-refresh'] ? 'hard' : flags.refresh ? 'normal' : undefined;
    const app = await getApp(cli, client, { ...name, ...(refresh && { refresh }) });
    positions.push(...names.map((source) => positionOf(cli, app, source)));
    const query = { applicationName: name.name, appNamespace: name.appNamespace };
    const { items: resources = [] } = await appService(client).managedResources(query, {
      signal: cli.signal,
    });
    const settings = await client.service('cluster.SettingsService').get({}, { signal: cli.signal });
    const context = { app, name, settings, resources };
    const isServerSide = isServerSideDiff(cli, app, flags['server-side-diff']);
    if (isServerSide && local !== '' && !isGeneratedThere)
      cli.fatal('--server-side-diff with --local requires --server-side-generate.');

    const noCache = flags['hard-refresh'];
    let targets: KubernetesObject[];
    let isWithoutSecrets = false;
    if (hasMultipleSources(app.spec) && revisions.length > 0 && positions.length > 0) {
      const { length } = app.spec.sources ?? [];
      if (positions.some((position) => position <= 0 || position > length))
        cli.fatal(
          'source-position cannot be less than 1 or more than number of sources in the app. Counting starts at 1.',
        );
      targets = await targetsAt(cli, client, name, { revisions, positions }, noCache);
    } else if (revision !== '') targets = await targetsAt(cli, client, name, { revision }, noCache);
    else if (local !== '' && isGeneratedThere)
      targets = await sendLocalFiles(cli, client, name, local, flags['local-include']);
    else if (local !== '') {
      cli.io.stderr.write(
        'Warning: local diff without --server-side-generate is deprecated and does not work with plugins. Server-side generation will be the default in v2.7.',
      );
      const files = { path: local, root: flags['local-repo-root'], settings };
      targets = withoutSecrets(cli, objectsOf(await loadLocalManifests(cli, client, app, files)));
      isWithoutSecrets = true;
    } else targets = currentTargets(context);

    const isDifferent = await printDifferences(cli, client, context, targets, {
      isServerSide,
      jqTimeout: flags['ignore-normalizer-jq-execution-timeout'],
      concurrency,
      maxBatchKb: flags['server-side-diff-max-batch-kb'],
      withoutSecrets: isWithoutSecrets,
    });
    if (isDifferent && flags['exit-code']) cli.exit(flags['diff-exit-code']);
  },
});

/** The flag wins over the annotation of the application. */
function isServerSideDiff(cli: Cli, app: Application, flag: boolean): boolean {
  const isAnnotated = wantsServerSideDiff(app);
  if (!cli.isSet('server-side-diff')) return isAnnotated;
  if (flag && !isAnnotated)
    cli.io.stderr.write('Warning: Application does not have ServerSideDiff=true annotation.\n');
  return flag;
}
