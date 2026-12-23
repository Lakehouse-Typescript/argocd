/** What was deployed before, and the way back to it. */
import { useState } from 'preact/hooks';
import type { Application, ApplicationSource, RevisionHistory } from '../../api/types.ts';
import { stringifyYaml } from '../../yaml/index.ts';
import { api, location, notify, setParameters } from '../browser.tsx';
import { useStore } from '../hooks.tsx';
import { isAutoSynced, locationOf } from '../lib/application.ts';
import { path } from '../lib/request.ts';
import { formatSpan, parseTime } from '../lib/time.ts';
import { DiffView } from '../parts/code.tsx';
import { Button, RelativeTime } from '../parts/controls.tsx';
import { ConfirmDialog, Dialog, Empty, Notice } from '../parts/feedback.tsx';
import { CheckField } from '../parts/form.tsx';
import { RevisionLine } from './revision.tsx';

const sourcesOfEntry = ({ sources, source }: RevisionHistory): readonly ApplicationSource[] =>
  sources && sources.length > 0 ? sources : source ? [source] : [];

const revisionsOf = ({ revisions, revision }: RevisionHistory): readonly string[] =>
  revisions && revisions.length > 0 ? revisions : revision ? [revision] : [];

export function HistoryTab({ application }: { application: Application }) {
  const { search } = useStore(location);
  const entries = (application.status?.history ?? []).toReversed();
  const wanted = search.get('rollback');
  const target = entries.find(({ id }, index) => index > 0 && String(id) === wanted);
  const [compared, setCompared] = useState<RevisionHistory>();
  if (entries.length === 0)
    return (
      <Empty icon="history" title="Nothing was deployed yet">
        Every successful sync appears here, and you can go back to it.
      </Empty>
    );
  const [newest] = entries;
  return (
    <>
      <ol class="history" aria-label="Deployments, newest first">
        {entries.map((entry, index) => (
          <li key={entry.id} class="card">
            <Entry application={application} entry={entry} isCurrent={index === 0} />
            {index > 0 && (
              <div class="history-actions">
                <Button onClick={() => setCompared(entry)}>Compare sources</Button>
                <Button icon="rollback" onClick={() => setParameters({ rollback: String(entry.id) })}>
                  Roll back
                </Button>
              </div>
            )}
          </li>
        ))}
      </ol>
      {target && (
        <RollbackDialog
          application={application}
          entry={target}
          onClose={() => setParameters({ rollback: undefined, page: 'history' }, { replace: true })}
        />
      )}
      {compared && newest && (
        <Dialog
          title={`Source of deployment ${compared.id} and of the newest one`}
          size="large"
          onClose={() => setCompared(undefined)}
        >
          <DiffView
            label="Sources"
            before={stringifyYaml({ sources: sourcesOfEntry(compared), revisions: revisionsOf(compared) })}
            after={stringifyYaml({ sources: sourcesOfEntry(newest), revisions: revisionsOf(newest) })}
          />
        </Dialog>
      )}
    </>
  );
}

function Entry({
  application,
  entry,
  isCurrent,
}: {
  application: Application;
  entry: RevisionHistory;
  isCurrent: boolean;
}) {
  const started = parseTime(entry.deployStartedAt);
  const ended = parseTime(entry.deployedAt);
  const { username, automated } = entry.initiatedBy ?? {};
  const sources = sourcesOfEntry(entry);
  const revisions = revisionsOf(entry);
  return (
    <div class="history-entry">
      <p class="inline">
        <strong>
          <RelativeTime time={entry.deployedAt} />
        </strong>
        {isCurrent && <span class="chip">newest</span>}
        <span class="muted">
          {started !== undefined && ended !== undefined && `took ${formatSpan(ended - started)}, `}
          {automated ? 'automated' : username ? `by ${username}` : ''} · no. {entry.id}
        </span>
      </p>
      <ul class="stack history-sources">
        {revisions.map((revision, index) => (
          // Sources are known by their position.
          <li key={String(index)}>
            {sources.length > 1 && (
              <span class="muted">
                {sources[index]?.name || (sources[index] && locationOf(sources[index]))}
              </span>
            )}
            <RevisionLine application={application} revision={revision} index={index} historyId={entry.id} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function RollbackDialog({
  application,
  entry,
  onClose,
}: {
  application: Application;
  entry: RevisionHistory;
  onClose: () => void;
}) {
  const [isPruning, setPruning] = useState(false);
  const { name = '', namespace } = application.metadata;
  const isAutomated = isAutoSynced(application.spec);
  const rollBack = async (): Promise<void> => {
    if (isAutomated) await turnOffAutomation(application);
    await api.post(path`/v1/applications/${name}/rollback`, {
      id: entry.id,
      appNamespace: namespace,
      prune: isPruning,
    });
    notify(`Rolling back ${name}`);
  };
  return (
    <ConfirmDialog
      title={`Roll back to deployment ${entry.id}?`}
      action={isAutomated ? 'Turn off automated sync and roll back' : 'Roll back'}
      look="primary"
      onConfirm={rollBack}
      onClose={onClose}
    >
      <Entry application={application} entry={entry} isCurrent={false} />
      {isAutomated && (
        <Notice severity="warning">
          Automated sync has to be turned off first. Otherwise it would undo the rollback at once.
        </Notice>
      )}
      <CheckField
        label="Prune"
        hint="Deletes resources that this deployment did not have"
        checked={isPruning}
        onChange={setPruning}
      />
    </ConfirmDialog>
  );
}

async function turnOffAutomation({ metadata }: Application): Promise<void> {
  const { name = '', namespace } = metadata;
  const url = path`/v1/applications/${name}`;
  const latest = await api.get<Application>(url, { query: { appNamespace: namespace } });
  const { syncPolicy } = latest.spec;
  const automated = { ...syncPolicy?.automated, enabled: false };
  await api.put(url, { ...latest, spec: { ...latest.spec, syncPolicy: { ...syncPolicy, automated } } });
}
