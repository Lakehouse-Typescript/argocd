/** Starts syncs of one application or of many. */
import { useMemo, useState } from 'preact/hooks';
import type { Application, RetryStrategy } from '../../api/types.ts';
import { errorMessage } from '../../errors.ts';
import { forEachApplication, type Outcome, sync } from '../actions.tsx';
import { applicationLink, notify, settings } from '../browser.tsx';
import { useRevisions } from '../data.tsx';
import { useAction } from '../hooks.tsx';
import { isAutoSynced, keyOf, locationOf, sourcesOf } from '../lib/application.ts';
import { resourceKey } from '../lib/resource-tree.ts';
import {
  dangersOf,
  FLAG_OPTIONS,
  isDuration,
  optionValue,
  REPLACE_OPTION,
  type SyncChoice,
  type SyncDangers,
  syncableResources,
  syncRequest,
  withOption,
} from '../lib/sync-options.ts';
import { Button, Choice, Link, Spinner } from '../parts/controls.tsx';
import { ConfirmDialog, Dialog, Notice } from '../parts/feedback.tsx';
import { CheckField, FieldGroup, SelectField, TextField } from '../parts/form.tsx';
import { HealthBadge, SyncBadge, ToneBadge } from '../parts/status.tsx';

/** The options of a sync that are on or off, and how pruning goes on. */
export function SyncOptionFields({
  options,
  onChange,
}: {
  options: readonly string[];
  onChange: (options: string[]) => void;
}) {
  const flags =
    settings().syncWithReplaceAllowed === false ? FLAG_OPTIONS : [...FLAG_OPTIONS, REPLACE_OPTION];
  return (
    <>
      <div class="check-grid">
        {flags.map(({ name, on, label, hint }) => (
          <CheckField
            key={name}
            label={label}
            hint={hint}
            checked={optionValue(options, name) === on}
            onChange={(checked) => onChange(withOption(options, name, checked ? on : undefined))}
          />
        ))}
      </div>
      <SelectField
        label="When pruning, delete what belongs to a resource"
        value={optionValue(options, 'PrunePropagationPolicy') ?? 'foreground'}
        options={[
          { value: 'foreground', label: 'First (foreground)' },
          { value: 'background', label: 'Afterwards (background)' },
          { value: 'orphan', label: 'Never (orphan)' },
        ]}
        onChange={(value) =>
          onChange(withOption(options, 'PrunePropagationPolicy', value === 'foreground' ? undefined : value))
        }
      />
    </>
  );
}

const DEFAULT_RETRY: RetryStrategy = {
  limit: 2,
  backoff: { duration: '5s', factor: 2, maxDuration: '3m0s' },
};

const durationError = (text: string | undefined): string | undefined =>
  !text || isDuration(text) || /^\d+$/.test(text) ? undefined : 'Write it like 30s, 5m or 1h30m';

/** Whether and how a failed sync is tried again. */
export function RetryFields({
  retry,
  onChange,
}: {
  retry: RetryStrategy | undefined;
  onChange: (retry: RetryStrategy | undefined) => void;
}) {
  const { limit = 0, backoff = {}, refresh = false } = retry ?? {};
  const change = (changes: Partial<RetryStrategy>): void => onChange({ ...retry, ...changes });
  return (
    <>
      <CheckField
        label="Try again when it fails"
        checked={retry !== undefined}
        onChange={(checked) => onChange(checked ? DEFAULT_RETRY : undefined)}
      />
      {retry && (
        <>
          <div class="field-row">
            <TextField
              label="Attempts"
              hint="-1 never gives up"
              type="number"
              value={String(limit)}
              onChange={(text) => change({ limit: Math.trunc(Number(text)) || 0 })}
            />
            <TextField
              label="First pause"
              value={backoff.duration ?? ''}
              error={durationError(backoff.duration)}
              onChange={(duration) => change({ backoff: { ...backoff, duration } })}
            />
            <TextField
              label="Longest pause"
              value={backoff.maxDuration ?? ''}
              error={durationError(backoff.maxDuration)}
              onChange={(maxDuration) => change({ backoff: { ...backoff, maxDuration } })}
            />
            <TextField
              label="Each pause longer by"
              type="number"
              value={String(backoff.factor ?? 2)}
              onChange={(text) => change({ backoff: { ...backoff, factor: Math.trunc(Number(text)) || 1 } })}
            />
          </div>
          <CheckField
            label="Use the newest revision for another try"
            checked={refresh}
            onChange={(checked) => change({ refresh: checked })}
          />
        </>
      )}
    </>
  );
}

const startChoice = (application: Application, resources: ReadonlySet<string> | undefined): SyncChoice => ({
  revisions: sourcesOf(application.spec).map(({ targetRevision }) => targetRevision ?? ''),
  isPruning: false,
  isDryRun: false,
  isApplyOnly: false,
  isForced: false,
  options: application.spec.syncPolicy?.syncOptions ?? [],
  retry: application.spec.syncPolicy?.retry,
  resources,
});

/** Everything that a sync of one application can do. */
export function SyncDialog({
  application,
  resources,
  onClose,
}: {
  application: Application;
  /** The keys of resources that are chosen at first. Undefined chooses all. */
  resources?: ReadonlySet<string> | undefined;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState(() => startChoice(application, resources));
  const [isConfirming, setConfirming] = useState(false);
  const { isRunning, error, run } = useAction();
  const change = (changes: Partial<SyncChoice>): void => setChoice((current) => ({ ...current, ...changes }));
  const dangers = dangersOf(application, choice);
  const start = async (): Promise<void> => {
    await sync(application, syncRequest(application, choice));
    notify(choice.isDryRun ? 'Dry run started' : `Syncing ${application.metadata.name}`);
    onClose();
  };
  const submit = (): void => {
    if (choice.resources?.size === 0) return;
    if (!choice.isDryRun && (dangers.pruned.length > 0 || dangers.isReplacing || dangers.isForced))
      setConfirming(true);
    else run(start);
  };
  const count = choice.resources?.size;
  return (
    <Dialog
      title={`Sync ${application.metadata.name}`}
      size="side"
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            look="primary"
            icon="sync"
            isBusy={isRunning}
            aria-disabled={count === 0 || undefined}
          >
            {choice.isDryRun ? 'Dry run' : 'Sync'}
            {count === undefined ? '' : ` ${count} ${count === 1 ? 'resource' : 'resources'}`}
          </Button>
        </>
      }
    >
      <div class="stack">
        {error !== undefined && (
          <Notice severity="error" title="The sync was not started">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
        <RevisionFields application={application} choice={choice} onChange={change} />
        <div class="check-grid">
          <CheckField
            label="Prune"
            hint="Deletes resources that are no longer in the source"
            checked={choice.isPruning}
            onChange={(isPruning) => change({ isPruning })}
          />
          <CheckField
            label="Dry run"
            hint="Changes nothing and shows what would happen"
            checked={choice.isDryRun}
            onChange={(isDryRun) => change({ isDryRun })}
          />
          <CheckField
            label="Apply only"
            hint="Skips the hooks"
            checked={choice.isApplyOnly}
            onChange={(isApplyOnly) => change({ isApplyOnly })}
          />
          <CheckField
            label="Force"
            hint="Deletes and creates again what cannot be changed"
            checked={choice.isForced}
            onChange={(isForced) => change({ isForced })}
          />
        </div>
        <ResourceChoice
          application={application}
          chosen={choice.resources}
          onChange={(next) => change({ resources: next })}
        />
        <details class="more" open={choice.options.length > 0}>
          <summary>Sync options</summary>
          <div class="stack">
            <SyncOptionFields options={choice.options} onChange={(options) => change({ options })} />
          </div>
        </details>
        <details class="more" open={choice.retry !== undefined}>
          <summary>Retry</summary>
          <div class="stack">
            <RetryFields retry={choice.retry} onChange={(retry) => change({ retry })} />
          </div>
        </details>
      </div>
      {isConfirming && (
        <ConfirmDialog
          title="This sync destroys something"
          action="Sync anyway"
          typed={dangers.isEverythingPruned ? application.metadata.name : undefined}
          onConfirm={start}
          onClose={() => setConfirming(false)}
        >
          <DangerList dangers={dangers} />
        </ConfirmDialog>
      )}
    </Dialog>
  );
}

function RevisionFields({
  application,
  choice,
  onChange,
}: {
  application: Application;
  choice: SyncChoice;
  onChange: (changes: Partial<SyncChoice>) => void;
}) {
  const { spec } = application;
  const sources = sourcesOf(spec);
  const isPinned =
    isAutoSynced(spec) &&
    choice.revisions.some((revision, index) => revision !== (sources[index]?.targetRevision ?? ''));
  return (
    <div class="stack">
      {sources.map((source, index) => (
        <RevisionField
          // Sources have no identity but their position.
          key={String(index)}
          label={
            sources.length > 1
              ? `Revision of ${source.ref ? `$${source.ref}` : locationOf(source)}`
              : 'Revision'
          }
          source={source}
          project={spec.project}
          value={choice.revisions[index] ?? ''}
          onChange={(revision) => onChange({ revisions: choice.revisions.with(index, revision) })}
        />
      ))}
      {isPinned && (
        <Notice severity="warning">
          This application syncs itself. The next automated sync brings back the revision of its spec.
        </Notice>
      )}
    </div>
  );
}

function RevisionField({
  label,
  source,
  project,
  value,
  onChange,
}: {
  label: string;
  source: ReturnType<typeof sourcesOf>[number];
  project: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const suggestions = useRevisions({ repoURL: source.repoURL, chart: source.chart, project });
  return (
    <TextField
      label={label}
      hint={<span title={source.repoURL}>{source.repoURL}</span>}
      placeholder={source.chart ? 'newest version' : 'HEAD'}
      suggestions={suggestions}
      value={value}
      onChange={onChange}
    />
  );
}

function DangerList({ dangers }: { dangers: SyncDangers }) {
  const { pruned, isEverythingPruned, isReplacing, isForced } = dangers;
  return (
    <div class="stack">
      {pruned.length > 0 && (
        <div>
          <p>
            {isEverythingPruned
              ? 'Every resource of this application will be deleted:'
              : `${pruned.length === 1 ? 'This resource' : `These ${pruned.length} resources`} will be deleted:`}
          </p>
          <ul class="danger-list">
            {pruned.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {isReplacing && (
        <p>Replace may delete resources and create them again, which interrupts what runs in them.</p>
      )}
      {isForced && <p>Force deletes resources that cannot be changed and creates them again.</p>}
    </div>
  );
}

type Preset = 'all' | 'some';

/** Limits a sync to some resources. */
function ResourceChoice({
  application,
  chosen,
  onChange,
}: {
  application: Application;
  chosen: ReadonlySet<string> | undefined;
  onChange: (chosen: ReadonlySet<string> | undefined) => void;
}) {
  const [search, setSearch] = useState('');
  const resources = useMemo(
    () => syncableResources(application).map((resource) => ({ resource, key: resourceKey(resource) })),
    [application],
  );
  const words = search.toLowerCase().split(/\s+/);
  const shown = resources.filter(({ resource: { kind, name } }) => {
    const text = `${kind}/${name}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const drifted = resources.filter(({ resource }) => resource.status !== 'Synced');
  const set = (keys: readonly { key: string }[]): void => onChange(new Set(keys.map(({ key }) => key)));
  return (
    <FieldGroup title="Resources">
      <Choice<Preset>
        label="Resources to sync"
        value={chosen ? 'some' : 'all'}
        options={[
          { value: 'all', label: `All (${resources.length})` },
          { value: 'some', label: 'Choose' },
        ]}
        onChange={(value) => {
          if (value === 'all') onChange(undefined);
          else set(drifted.length > 0 ? drifted : resources);
        }}
      />
      {chosen && (
        <div class="resource-choice field">
          <input
            type="search"
            aria-label="Search resources"
            placeholder="Kind or name…"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
          />
          <div class="inline">
            <Button look="quiet" onClick={() => set(shown)}>
              All {search && 'found'}
            </Button>
            <Button look="quiet" onClick={() => set(drifted)}>
              Out of sync ({drifted.length})
            </Button>
            <Button look="quiet" onClick={() => onChange(new Set())}>
              None
            </Button>
          </div>
          <ul class="resource-choices">
            {shown.slice(0, 500).map(({ key, resource }) => (
              <li key={key}>
                <label>
                  <input
                    type="checkbox"
                    checked={chosen.has(key)}
                    onChange={() => {
                      const next = new Set(chosen);
                      if (!next.delete(key)) next.add(key);
                      onChange(next);
                    }}
                  />
                  <span class="resource-choice-name" title={key}>
                    {resource.kind} <strong>{resource.name}</strong>
                    {resource.namespace && <span class="muted"> {resource.namespace}</span>}
                  </span>
                  {resource.requiresPruning ? (
                    <ToneBadge tone="attention">Prune</ToneBadge>
                  ) : (
                    <SyncBadge status={resource.status} />
                  )}
                </label>
              </li>
            ))}
          </ul>
          {shown.length > 500 && <p class="field-hint">Search to see the other {shown.length - 500}.</p>}
        </div>
      )}
    </FieldGroup>
  );
}

/** Syncs many applications with the same options, each at the revision of its spec. */
export function SyncManyDialog({
  applications,
  onClose,
  onDone,
}: {
  applications: readonly Application[];
  onClose: () => void;
  /** Called when all syncs were started. */
  onDone: () => void;
}) {
  // The list behind the dialog goes on changing. What is synced is what was chosen.
  const [chosen] = useState(applications);
  const [isPruning, setPruning] = useState(false);
  const [isDryRun, setDryRun] = useState(false);
  const [isForced, setForced] = useState(false);
  const [onlyDrifted, setOnlyDrifted] = useState(false);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const { isRunning, run } = useAction();
  const wanted = onlyDrifted ? chosen.filter(({ status }) => status?.sync?.status !== 'Synced') : chosen;
  const failed = [...outcomes.values()].filter(({ error }) => error !== undefined);
  const isDone = outcomes.size > 0 && !isRunning;
  const start = async (): Promise<void> => {
    const results = await forEachApplication(
      wanted.filter(
        (application) => !outcomes.has(keyOf(application)) || outcomes.get(keyOf(application))?.error,
      ),
      (application) => {
        const choice = { ...startChoice(application, undefined), isPruning, isDryRun, isForced };
        return sync(application, syncRequest(application, choice));
      },
      (outcome) => setOutcomes((current) => new Map(current).set(keyOf(outcome.application), outcome)),
    );
    if (results.some(({ error }) => error !== undefined)) return;
    notify(`Started ${results.length} ${results.length === 1 ? 'sync' : 'syncs'}`);
    onDone();
    onClose();
  };
  return (
    <Dialog
      title={`Sync ${wanted.length} ${wanted.length === 1 ? 'application' : 'applications'}`}
      size="side"
      onClose={onClose}
      onSubmit={() => run(start)}
      footer={
        <>
          <Button onClick={onClose}>{isDone ? 'Close' : 'Cancel'}</Button>
          <Button
            type="submit"
            look="primary"
            icon="sync"
            isBusy={isRunning}
            aria-disabled={wanted.length === 0 || undefined}
          >
            {isDone ? `Try ${failed.length} again` : isDryRun ? 'Dry run' : 'Sync'}
          </Button>
        </>
      }
    >
      <div class="stack">
        <div class="check-grid">
          <CheckField
            label="Prune"
            hint="Deletes what is no longer in the source"
            checked={isPruning}
            onChange={setPruning}
          />
          <CheckField label="Dry run" hint="Changes nothing" checked={isDryRun} onChange={setDryRun} />
          <CheckField
            label="Force"
            hint="Deletes and creates again what cannot be changed"
            checked={isForced}
            onChange={setForced}
          />
          <CheckField label="Only those out of sync" checked={onlyDrifted} onChange={setOnlyDrifted} />
        </div>
        {!isDryRun && (isPruning || isForced) && (
          <Notice severity="warning">
            {isPruning && 'Resources that are no longer in the sources will be deleted. '}
            {isForced && 'Resources that cannot be changed will be deleted and created again.'}
          </Notice>
        )}
        <ul class="outcomes">
          {wanted.slice(0, 200).map((application) => {
            const outcome = outcomes.get(keyOf(application));
            return (
              <li key={keyOf(application)}>
                <Link to={applicationLink(application.metadata)}>{application.metadata.name}</Link>
                {outcome === undefined ? (
                  isRunning ? (
                    <Spinner label="Waiting" />
                  ) : (
                    <HealthBadge status={application.status?.health?.status} />
                  )
                ) : outcome.error === undefined ? (
                  <ToneBadge tone="good">Started</ToneBadge>
                ) : (
                  <span class="field-error long-text">{outcome.error}</span>
                )}
              </li>
            );
          })}
        </ul>
        {wanted.length > 200 && <p class="muted">and {wanted.length - 200} more</p>}
      </div>
    </Dialog>
  );
}
