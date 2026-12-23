/** Builds requests to sync, and reads and writes the options of a sync. */
import type { Application, RetryStrategy, SyncOperationResource, SyncStrategy } from '../../api/types.ts';
import { resourceKey } from './resource-tree.ts';

/** An option that is on or off. `on` is the text that differs from the default. */
export interface FlagOption {
  readonly name: string;
  readonly on: 'true' | 'false';
  readonly label: string;
  readonly hint: string;
}

/** An option with a few values. The first one is the default. */
export interface ChoiceOption {
  readonly name: string;
  readonly values: readonly string[];
  readonly label: string;
}

export const FLAG_OPTIONS: readonly FlagOption[] = [
  {
    name: 'CreateNamespace',
    on: 'true',
    label: 'Create the namespace',
    hint: 'Creates the target namespace when it does not exist',
  },
  {
    name: 'ServerSideApply',
    on: 'true',
    label: 'Server-side apply',
    hint: 'Lets the Kubernetes API merge the fields',
  },
  {
    name: 'ApplyOutOfSyncOnly',
    on: 'true',
    label: 'Only what is out of sync',
    hint: 'Leaves synced resources untouched',
  },
  { name: 'PruneLast', on: 'true', label: 'Prune last', hint: 'Deletes after everything else is healthy' },
  {
    name: 'RespectIgnoreDifferences',
    on: 'true',
    label: 'Respect ignored differences',
    hint: 'Keeps the live value of fields whose differences are ignored',
  },
  {
    name: 'Validate',
    on: 'false',
    label: 'Skip schema validation',
    hint: 'Applies manifests that the schema refuses',
  },
];

/** Deletes and creates again. The server may forbid it. */
export const REPLACE_OPTION: FlagOption = {
  name: 'Replace',
  on: 'true',
  label: 'Replace',
  hint: 'Replaces or creates again instead of applying',
};

export const CHOICE_OPTIONS: readonly ChoiceOption[] = [
  {
    name: 'PrunePropagationPolicy',
    values: ['foreground', 'background', 'orphan'],
    label: 'Propagation when pruning',
  },
  { name: 'Prune', values: ['true', 'false', 'confirm'], label: 'Prune resources' },
  { name: 'Delete', values: ['true', 'false', 'confirm'], label: 'Delete with the application' },
];

/** The value of an option such as `Replace=true`. */
export function optionValue(options: readonly string[], name: string): string | undefined {
  const found = options.find((option) => option.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

/** The options with another value for one of them. Undefined removes it. */
export function withOption(options: readonly string[], name: string, value: string | undefined): string[] {
  const others = options.filter((option) => !option.startsWith(`${name}=`));
  return value === undefined ? others : [...others, `${name}=${value}`];
}

/** What a person has chosen for a sync. */
export interface SyncChoice {
  /** One revision for each source. */
  readonly revisions: readonly string[];
  readonly isPruning: boolean;
  readonly isDryRun: boolean;
  readonly isApplyOnly: boolean;
  readonly isForced: boolean;
  readonly options: readonly string[];
  readonly retry: RetryStrategy | undefined;
  /** The keys of the resources to sync. Undefined means all. */
  readonly resources: ReadonlySet<string> | undefined;
}

/** The body of a request to sync. */
export interface SyncRequest {
  appNamespace: string | undefined;
  revision?: string;
  revisions?: string[];
  sourcePositions?: number[];
  prune: boolean;
  dryRun: boolean;
  strategy: SyncStrategy;
  resources: SyncOperationResource[] | null;
  syncOptions: { items: string[] } | null;
  retryStrategy?: RetryStrategy;
}

/** The body for a choice. Applications with several sources get revisions by position, starting with 1. */
export function syncRequest(application: Application, choice: SyncChoice): SyncRequest {
  const { revisions, isPruning, isDryRun, isApplyOnly, isForced, options, retry, resources } = choice;
  const { sources } = application.spec;
  const targets = (sources ?? []).map(({ targetRevision }) => targetRevision ?? '');
  const changed = targets.flatMap((target, index) => {
    const revision = revisions[index] ?? '';
    return revision === '' || revision === target ? [] : [{ position: index + 1, revision }];
  });
  const isList = targets.length > 0 && !application.spec.sourceHydrator;
  const force = { force: isForced };
  return {
    appNamespace: application.metadata.namespace,
    ...(isList
      ? changed.length > 0 && {
          revisions: changed.map(({ revision }) => revision),
          sourcePositions: changed.map(({ position }) => position),
        }
      : { revision: revisions[0] ?? '' }),
    prune: isPruning,
    dryRun: isDryRun,
    strategy: isApplyOnly ? { apply: force } : { hook: force },
    resources: resources ? selectedResources(application, resources) : null,
    syncOptions: { items: [...options] },
    ...(retry ? { retryStrategy: retry } : {}),
  };
}

function selectedResources(application: Application, keys: ReadonlySet<string>): SyncOperationResource[] {
  return syncableResources(application)
    .filter((resource) => keys.has(resourceKey(resource)))
    .map(({ group = '', kind = '', name = '', namespace = '' }) => ({ group, kind, name, namespace }));
}

/** The resources that a sync can be limited to. Hooks always run with the sync. */
export const syncableResources = (application: Application) =>
  (application.status?.resources ?? []).filter(({ hook }) => !hook);

/** What a sync destroys. The person has to confirm it. */
export interface SyncDangers {
  /** Resources that would be deleted, as `Kind/name`. */
  readonly pruned: readonly string[];
  /** Whether nothing would be left of the application. */
  readonly isEverythingPruned: boolean;
  readonly isReplacing: boolean;
  readonly isForced: boolean;
}

export function dangersOf(application: Application, choice: SyncChoice): SyncDangers {
  const all = syncableResources(application);
  const { resources } = choice;
  const selected = resources ? all.filter((resource) => resources.has(resourceKey(resource))) : all;
  const pruned = choice.isPruning ? selected.filter(({ requiresPruning }) => requiresPruning) : [];
  return {
    pruned: pruned.map(({ kind, name }) => `${kind}/${name}`),
    isEverythingPruned: pruned.length > 0 && pruned.length === all.length,
    isReplacing: optionValue(choice.options, 'Replace') === 'true',
    isForced: choice.isForced,
  };
}

const DURATION = /^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/;

/** Whether a text is a duration such as `1h10m`. */
export const isDuration = (text: string): boolean => DURATION.test(text.trim());
