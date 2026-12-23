/** `argocd admin import`: brings back what `argocd admin export` has written. */

import { retry } from '../../../async.ts';
import { hasReason } from '../../../cluster/api-error.ts';
import type { ResourceType } from '../../../cluster/client.ts';
import { ArgoError, errorMessage } from '../../../errors.ts';
import { durationToString, RFC3339 } from '../../../gotemplate/time.ts';
import { equalJson, getObject } from '../../../json/index.ts';
import {
  gvkOf,
  type KubernetesObject,
  keyText,
  type ObjectMeta,
  resourceKeyOf,
  withNamespace,
} from '../../../kube/types.ts';
import { isNamespaceEnabled } from '../../../project/namespaces.ts';
import { APPLICATION_SETS, APPLICATIONS, PROJECTS } from '../../../server/resource-types.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { globalFlags } from '../../global-flags.ts';
import { type KubeAccess, openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { bool, type FlagValues, text, textList } from '../../parser/flags.ts';
import { readInput } from '../../remote-file.ts';
import { localTime } from '../../time.ts';
import { chosenNamespaces, isArgoCdSecret, MAIN_CONFIG_MAPS, type OtherNamespaces } from './backup.ts';
import { CONFIG_MAPS, listObjects, readObjects, SECRETS } from './common.ts';

const importFlags = {
  'application-namespaces': textList({
    usage:
      "Comma separated list of namespace globs to which import of applications is allowed. If not provided, value from 'application.namespaces' in argocd-cmd-params-cm will be used. If it's not defined, only applications without an explicit namespace will be imported to the Argo CD namespace",
  }),
  'applicationset-namespaces': textList({
    usage:
      "Comma separated list of namespace globs which import of applicationsets is allowed. If not provided, value from 'applicationsetcontroller.namespaces' in argocd-cmd-params-cm will be used. If it's not defined, only applicationsets without an explicit namespace will be imported to the Argo CD namespace",
  }),
  'dry-run': bool({ usage: 'Print what will be performed' }),
  'ignore-tracking': bool({
    usage: 'Do not update the tracking annotation if the resource is already tracked',
  }),
  'override-on-conflict': bool({ usage: 'Override the resource on conflict when updating resources' }),
  prune: bool({ usage: 'Prune secrets, applications and projects which do not appear in the backup' }),
  'skip-resources-with-label': text({
    usage:
      "Skip importing resources based on the label e.g. '--skip-resources-with-label my-label/example.io=true'",
  }),
  'stop-operation': bool({ usage: 'Stop any existing operations' }),
  verbose: bool({ usage: 'Verbose output (versus only changed output)' }),
};

/** `argocd admin import` */
export const importCommand = command({
  use: 'import SOURCE',
  short: "Import Argo CD data from stdin (specify `-') or a file",
  persistentFlags: (defaults) => ({
    ...kubeFlags,
    'prompts-enabled': globalFlags(defaults)['prompts-enabled'],
  }),
  flags: importFlags,
  run: async (cli, args, flags) => {
    const file = onlyArgument(cli, args);
    const access = openKube(cli);
    cli.printLine(`import process started ${access.namespace}`);
    const start = performance.now();
    const text = file === '-' ? await readInput(cli) : await cli.readFile(file);
    const namespaces = await chosenNamespaces(cli, access, flags);
    await new Import(cli, access, flags, namespaces).run(readObjects(text));
    const duration = durationToString(BigInt(Math.round((performance.now() - start) * 1e6)));
    const now = localTime(new Date(), cli.env).format(RFC3339);
    cli.printLine(
      `Import process completed successfully in namespace ${access.namespace} at ${now}, duration: ${duration}`,
    );
  },
});

/** How often a conflict makes the program try again. */
const CONFLICT_RETRIES = {
  attempts: 5,
  delayMs: 10,
  isRetryable: (error: unknown): boolean => hasReason(error, 'Conflict'),
};

const TYPES: ReadonlyMap<string, ResourceType> = new Map([
  ['Secret', SECRETS],
  ['ConfigMap', CONFIG_MAPS],
  ['AppProject', PROJECTS],
  ['Application', APPLICATIONS],
  ['ApplicationSet', APPLICATION_SETS],
]);

/** One run of the command. */
class Import {
  readonly #cli: Cli;
  readonly #access: KubeAccess;
  readonly #flags: FlagValues<typeof importFlags>;
  readonly #namespaces: OtherNamespaces;
  /** Follows every message about a change. */
  readonly #suffix: string;

  constructor(
    cli: Cli,
    access: KubeAccess,
    flags: FlagValues<typeof importFlags>,
    namespaces: OtherNamespaces,
  ) {
    this.#cli = cli;
    this.#access = access;
    this.#flags = flags;
    this.#namespaces = namespaces;
    this.#suffix = flags['dry-run'] ? ' (dry run)' : '';
  }

  async run(objects: readonly KubernetesObject[]): Promise<void> {
    const live = await this.#liveObjects();
    for (const item of objects) {
      const object = item.metadata?.namespace ? item : withNamespace(item, this.#access.namespace);
      const key = keyText(resourceKeyOf(object));
      const current = live.get(key);
      live.delete(key);
      await this.#restore(object, current);
    }
    for (const object of live.values()) await this.#prune(object);
  }

  /** Everything that an export would have. */
  async #liveObjects(): Promise<Map<string, KubernetesObject>> {
    const { client, namespace } = this.#access;
    const { signal } = this.#cli;
    const { apps, sets } = this.#namespaces;
    const list = (type: ResourceType, isEverywhere = false) =>
      listObjects(client, type, { signal, ...(!isEverywhere && { namespace }) });
    const names: readonly string[] = MAIN_CONFIG_MAPS;
    const objects = [
      ...(await list(CONFIG_MAPS)).filter(({ metadata }) => names.includes(metadata?.name ?? '')),
      ...(await list(SECRETS)).filter(isArgoCdSecret),
      ...(await list(APPLICATIONS, apps.length > 0)).filter((object) => this.#isEnabled(object)),
      ...(await list(PROJECTS)),
    ];
    const applicationSets = await list(APPLICATION_SETS, sets.length > 0).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      this.#cli.log.warn(`argoproj.io/ApplicationSet: ${errorMessage(error)}\n`);
      return [];
    });
    objects.push(...applicationSets.filter((object) => this.#isEnabled(object)));
    return new Map(objects.map((object) => [keyText(resourceKeyOf(object)), object]));
  }

  /** Applications and application sets only count in the chosen namespaces. */
  #isEnabled(object: KubernetesObject): boolean {
    const { apps, sets } = this.#namespaces;
    const enabled = new Map([
      ['Application', apps],
      ['ApplicationSet', sets],
    ]).get(object.kind ?? '');
    const { namespace = '' } = object.metadata ?? {};
    return enabled === undefined || isNamespaceEnabled(namespace, this.#access.namespace, enabled);
  }

  async #restore(object: KubernetesObject, live: KubernetesObject | undefined): Promise<void> {
    const { verbose, 'ignore-tracking': ignoresTracking, 'stop-operation': stopsOperation } = this.#flags;
    const print = (text: string): void => this.#cli.printLine(text);
    const title = titleOf(object);
    const { namespace = '' } = object.metadata ?? {};
    if (this.#isSkipped(object)) return print(`Skipping ${title} in namespace ${namespace}`);
    if (!this.#isEnabled(object)) return;
    const type = typeOf(object);
    if (live === undefined) {
      const isDone = await this.#attempt(title, async (options) => {
        await this.#access.client.create(type, object, options);
      });
      if (isDone) print(`${title} in namespace ${namespace} created${this.#suffix}`);
      return;
    }
    const wanted = ignoresTracking ? withTrackingOf(object, live) : object;
    if (isSame(wanted, live) && !(stopsOperation && isOperating(live))) {
      if (verbose) print(`${title} unchanged${this.#suffix}`);
      return;
    }
    const isDone = await this.#attempt(title, () =>
      this.#update(type, updated(wanted, live, stopsOperation)),
    );
    if (isDone) print(`${title} in namespace ${namespace} updated${this.#suffix}`);
  }

  async #update(type: ResourceType, object: KubernetesObject): Promise<void> {
    const { client } = this.#access;
    const { name = '', namespace = '' } = object.metadata ?? {};
    const options = { namespace, signal: this.#cli.signal };
    try {
      await client.update(type, object, options);
    } catch (error) {
      if (!hasReason(error, 'Conflict')) throw error;
      this.#cli.printLine(
        `Failed to update ${titleOf(object)} in namespace ${namespace}: ${errorMessage(error)}`,
      );
      if (!this.#flags['override-on-conflict']) throw error;
      const { group, kind } = gvkOf(object);
      await retry(
        async () => {
          this.#cli.printLine(
            `Resource conflict: retrying update for Group: ${group}, Kind: ${kind}, Name: ${name}, Namespace: ${namespace}`,
          );
          const { metadata } = await client.get(type, name, options);
          const { resourceVersion } = metadata ?? {};
          const latest = { ...object.metadata, ...(resourceVersion !== undefined && { resourceVersion }) };
          await client.update(type, { ...object, metadata: latest }, options);
        },
        { ...CONFLICT_RETRIES, signal: this.#cli.signal },
      );
    }
  }

  /** Makes a change unless this is a dry run. False when the user may not do it, which is only logged. */
  async #attempt(
    title: string,
    change: (options: { signal: AbortSignal }) => Promise<void>,
    end = '',
  ): Promise<boolean> {
    if (this.#flags['dry-run']) return true;
    try {
      await change({ signal: this.#cli.signal });
      return true;
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.#cli.log.warn(`${title}: ${errorMessage(error)}${end}`);
      return false;
    }
  }

  /** Deletes an object that is not in the backup. */
  async #prune(object: KubernetesObject): Promise<void> {
    const { prune, 'dry-run': isDryRun } = this.#flags;
    const cli = this.#cli;
    const title = titleOf(object);
    const { name = '', namespace = '' } = object.metadata ?? {};
    if (this.#isSkipped(object))
      return cli.printLine(`Skipping pruning of ${title} in namespace ${namespace}`);
    if (!prune) return cli.printLine(`${title} needs pruning`);
    if (object.kind === 'ConfigMap') cli.fatal(`Unexpected kind 'ConfigMap' in prune list`);
    const { client } = this.#access;
    const type = typeOf(object);
    if (!isDryRun && !(await cli.confirm(`Are you sure you want to prune ${title} ? [y/n]`)))
      return cli.printLine(`The command to prune ${title} was cancelled.`);
    if (object.kind === 'Application' && !isDryRun) await this.#dropFinalizers(object);
    const isDone = await this.#attempt(
      title,
      async (options) => {
        await client.delete(type, name, { ...options, namespace });
      },
      '\n',
    );
    if (isDone) cli.printLine(`${title} pruned${this.#suffix}`);
  }

  /** The resources of the application stay. */
  async #dropFinalizers(object: KubernetesObject): Promise<void> {
    const { finalizers = [], ...metadata } = object.metadata ?? {};
    if (finalizers.length === 0) return;
    const { namespace = '' } = metadata;
    const options = { namespace, signal: this.#cli.signal };
    try {
      await this.#access.client.update(APPLICATIONS, { ...object, metadata }, options);
    } catch (error) {
      if (!hasReason(error, 'NotFound')) throw error;
    }
  }

  /** True for objects with the label that the user wants to skip. */
  #isSkipped({ metadata }: KubernetesObject): boolean {
    const [, name = '', value = ''] = /^([^=]+)=(.+)$/s.exec(this.#flags['skip-resources-with-label']) ?? [];
    return name !== '' && new Map(Object.entries(metadata?.labels ?? {})).get(name) === value;
  }
}

function typeOf({ kind = '' }: KubernetesObject): ResourceType {
  const type = TYPES.get(kind);
  if (type === undefined) throw new ArgoError('INVALID_ARGUMENT', `Unexpected kind '${kind}' in the backup`);
  return type;
}

function titleOf(object: KubernetesObject): string {
  const { group, kind } = gvkOf(object);
  return `${group}/${kind} ${object.metadata?.name ?? ''}`;
}

const isMissing = (error: unknown): boolean => hasReason(error, 'Forbidden') || hasReason(error, 'NotFound');

const isOperating = (live: KubernetesObject): boolean =>
  live.kind === 'Application' && (live['operation'] ?? undefined) !== undefined;

const TRACKING_ID = 'argocd.argoproj.io/tracking-id';
const INSTANCE = 'app.kubernetes.io/instance';

/** Keeps the marks of the application that manages the live object. */
function withTrackingOf(object: KubernetesObject, live: KubernetesObject): KubernetesObject {
  const { annotations, labels } = object.metadata ?? {};
  const kept = <T extends Readonly<Record<string, string>>>(
    texts: T | undefined,
    name: string,
    from = {},
  ) => {
    const value = new Map(Object.entries<string>(from)).get(name);
    return texts?.[name] === undefined || value === undefined ? texts : { ...texts, [name]: value };
  };
  return withMetadata(object, {
    annotations: kept(annotations, TRACKING_ID, live.metadata?.annotations),
    labels: kept(labels, INSTANCE, live.metadata?.labels),
  });
}

type Marks = { [N in 'annotations' | 'labels' | 'finalizers']?: ObjectMeta[N] | undefined };

/** Replaces fields of the metadata; `undefined` removes one. */
function withMetadata(object: KubernetesObject, changes: Marks): KubernetesObject {
  const { annotations, labels, finalizers, ...rest } = { ...object.metadata, ...changes };
  return {
    ...object,
    metadata: {
      ...rest,
      ...(annotations !== undefined && { annotations }),
      ...(labels !== undefined && { labels }),
      ...(finalizers !== undefined && { finalizers }),
    },
  };
}

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** True when an update would change nothing. */
function isSame(object: KubernetesObject, live: KubernetesObject): boolean {
  const relevant = (item: KubernetesObject) => {
    const { annotations, labels, finalizers } = item.metadata ?? {};
    const { [LAST_APPLIED]: _applied, ...others } = annotations ?? {};
    return {
      annotations: annotations && others,
      labels,
      finalizers,
      contents: contentsOf(item),
    };
  };
  return live.kind !== 'ApplicationSet' && equalJson(relevant(object), relevant(live));
}

function contentsOf(object: KubernetesObject): unknown[] {
  if (object.kind === 'Secret' || object.kind === 'ConfigMap') return [getObject(object, 'data')];
  const spec = getObject(object, 'spec');
  if (object.kind !== 'Application') return [spec];
  // These times change all the time.
  const { reconciledAt: _reconciled, observedAt: _observed, ...status } = getObject(object, 'status') ?? {};
  return [spec, object['status'] === undefined ? undefined : status];
}

/** The live object with everything that a user can change taken from the backup. */
function updated(
  object: KubernetesObject,
  live: KubernetesObject,
  stopsOperation: boolean,
): KubernetesObject {
  const { annotations, labels, finalizers } = object.metadata ?? {};
  const base = withMetadata(live, { annotations, labels, finalizers });
  if (live.kind === 'Secret' || live.kind === 'ConfigMap') return { ...base, data: object['data'] ?? null };
  const spec = object['spec'] ?? null;
  if (live.kind !== 'Application') return { ...base, spec };
  return {
    ...base,
    spec,
    ...(object['status'] !== undefined && { status: object['status'] }),
    ...(stopsOperation && { operation: null }),
  };
}
