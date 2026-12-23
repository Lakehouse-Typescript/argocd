/** What a sync did, resource by resource. */
import type { Application, OperationState, ResourceResult } from '../../api/types.ts';
import { api, notify } from '../browser.tsx';
import { useAction } from '../hooks.tsx';
import { shortRevision } from '../lib/links.ts';
import { path } from '../lib/request.ts';
import { formatSpan, parseTime } from '../lib/time.ts';
import { Button, RelativeTime } from '../parts/controls.tsx';
import { Dialog, LoadError } from '../parts/feedback.tsx';
import { PhaseBadge, type Tone, ToneBadge } from '../parts/status.tsx';
import { type Column, Table } from '../parts/table.tsx';

const RESULT_TONES: Readonly<Record<string, Tone>> = {
  Synced: 'good',
  SyncFailed: 'bad',
  Pruned: 'paused',
  PruneSkipped: 'attention',
  Succeeded: 'good',
  Failed: 'bad',
  Error: 'bad',
  Running: 'moving',
  Terminating: 'moving',
};
const RESULT_WORDS: Readonly<Record<string, string>> = {
  SyncFailed: 'Sync failed',
  PruneSkipped: 'Prune skipped',
};

const outcomeOf = ({ hookType, hookPhase, status }: ResourceResult): string =>
  (hookType ? hookPhase : status) ?? 'Unknown';

const COLUMNS: readonly Column<ResourceResult>[] = [
  {
    id: 'resource',
    role: 'main',
    label: 'Resource',
    render: ({ kind, name, namespace }) => (
      <>
        <span class="muted">{kind}</span> <strong>{name}</strong>
        {namespace && <span class="cell-more">{namespace}</span>}
      </>
    ),
  },
  {
    id: 'result',
    label: 'Result',
    render: (result) => {
      const outcome = outcomeOf(result);
      return (
        <ToneBadge tone={RESULT_TONES[outcome] ?? 'neutral'}>{RESULT_WORDS[outcome] ?? outcome}</ToneBadge>
      );
    },
  },
  {
    id: 'phase',
    label: 'Phase',
    render: ({ hookType, syncPhase }) => (hookType ? `${hookType} hook` : (syncPhase ?? 'Sync')),
  },
  {
    id: 'message',
    role: 'wide',
    label: 'Message',
    render: ({ message }) => <span class="long-text">{message}</span>,
  },
];

const keyOfResult = ({ group, kind, namespace, name, syncPhase, hookType }: ResourceResult): string =>
  [group, kind, namespace, name, syncPhase, hookType].join('/');

export function OperationDialog({
  application,
  state,
  onClose,
}: {
  application: Application;
  state: OperationState;
  onClose: () => void;
}) {
  const { isRunning, error, run } = useAction();
  const { name = '', namespace } = application.metadata;
  const { operation, syncResult, phase, message, startedAt, finishedAt, retryCount } = state;
  const { username, automated } = operation.initiatedBy ?? {};
  const started = parseTime(startedAt);
  const ended = parseTime(finishedAt);
  const revisions = syncResult?.revisions ?? (syncResult?.revision ? [syncResult.revision] : []);
  const terminate = async (): Promise<void> => {
    await api.delete(path`/v1/applications/${name}/operation`, { query: { appNamespace: namespace } });
    notify('Terminating the sync');
  };
  return (
    <Dialog
      title="Last sync"
      size="large"
      onClose={onClose}
      footer={
        <>
          {phase === 'Running' && (
            <Button look="danger" icon="stop" isBusy={isRunning} onClick={() => run(terminate)}>
              Terminate
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <div class="stack">
        {error !== undefined && <LoadError error={error} title="The sync was not terminated" />}
        <dl class="facts">
          <dt>Phase</dt>
          <dd>
            <PhaseBadge phase={phase} />
          </dd>
          {message && (
            <>
              <dt>Message</dt>
              <dd class="long-text">{message}</dd>
            </>
          )}
          <dt>Started</dt>
          <dd>
            <RelativeTime time={startedAt} />
            {started !== undefined && ended !== undefined && `, took ${formatSpan(ended - started)}`}
          </dd>
          <dt>Started by</dt>
          <dd>{automated ? 'automated sync' : username || 'unknown'}</dd>
          {revisions.length > 0 && (
            <>
              <dt>{revisions.length === 1 ? 'Revision' : 'Revisions'}</dt>
              <dd class="code-font">
                {revisions.map((revision) => shortRevision(revision)).join(', ')}
                {operation.sync?.dryRun && ' (dry run)'}
              </dd>
            </>
          )}
          {(retryCount ?? 0) > 0 && (
            <>
              <dt>Retries</dt>
              <dd>
                {retryCount} of {operation.retry?.limit ?? 0}
              </dd>
            </>
          )}
        </dl>
        {(syncResult?.resources?.length ?? 0) > 0 && (
          <Table
            label="Results"
            name="results"
            columns={COLUMNS}
            rows={syncResult?.resources ?? []}
            keyOf={keyOfResult}
          />
        )}
      </div>
    </Dialog>
  );
}
