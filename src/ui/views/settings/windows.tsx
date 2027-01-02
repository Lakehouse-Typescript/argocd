/** The sync windows of a project: when its applications may or may not sync. */
import { useState } from 'preact/hooks';
import type { InlineSyncWindow as SyncWindow } from '../../../api/types.ts';
import { equalJson } from '../../../json/index.ts';
import type { SyncWindowsResponse } from '../../../rpc/messages.ts';
import { api, location, notify } from '../../browser.tsx';
import { useLoaded, useStore } from '../../hooks.tsx';
import { path } from '../../lib/request.ts';
import { describeSchedule } from '../../lib/schedule.ts';
import { Button, Choice, IconButton } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { CheckField, FieldGroup, TextField, TextsEditor } from '../../parts/form.tsx';
import { ToneBadge } from '../../parts/status.tsx';
import { type Column, Table } from '../../parts/table.tsx';
import { FormDialog, type Removal, RemovalDialog } from './parts.tsx';
import { openTabItem, type ProjectProps } from './project-tab.ts';

interface Row {
  readonly window: SyncWindow;
  readonly index: number;
  /** Undefined until the server has told. */
  readonly isActive: boolean | undefined;
}

const targetsOf = ({ applications, namespaces, clusters, andOperator }: SyncWindow): string => {
  const parts = Object.entries({ applications, namespaces, clusters }).flatMap(([what, patterns]) =>
    patterns && patterns.length > 0 ? `${what} ${patterns.join(', ')}` : [],
  );
  return parts.length === 0 ? 'nothing' : parts.join(andOperator ? ' and ' : ' or ');
};

export function WindowsTab({ project, canEdit, update }: ProjectProps) {
  const { search } = useStore(location);
  const [removal, setRemoval] = useState<Removal>();
  const { syncWindows = [] } = project.spec;
  const { data } = useLoaded(
    (signal) =>
      api.get<SyncWindowsResponse>(path`/v1/projects/${project.metadata.name ?? ''}/syncwindows`, { signal }),
    [project.metadata.resourceVersion],
  );
  const rows = (syncWindows ?? []).map(
    (window, index): Row => ({
      window,
      index,
      isActive:
        data &&
        (data.windows ?? []).some(
          ({ kind, schedule, duration }) =>
            kind === window.kind && schedule === window.schedule && duration === window.duration,
        ),
    }),
  );
  const editIndex = search.get('editWindow');
  const edited = rows.find(({ index }) => String(index) === editIndex);
  const isNew = search.get('newWindow') !== null;
  const create = (
    <Button icon="add" disabled={!canEdit} onClick={() => openTabItem('newWindow', 'true')}>
      New sync window
    </Button>
  );
  /** Windows have no name, so the one that was shown is looked up in the newest version. */
  const replace = (before: SyncWindow | undefined, ...after: SyncWindow[]): Promise<void> =>
    update((spec) => {
      const windows = spec.syncWindows ?? [];
      const index = before ? windows.findIndex((window) => equalJson(window, before)) : -1;
      return {
        ...spec,
        syncWindows: index === -1 ? [...windows, ...after] : windows.toSpliced(index, 1, ...after),
      };
    });
  const columns: readonly Column<Row>[] = [
    {
      id: 'name',
      label: 'When',
      role: 'main',
      render: ({ window }) => (
        <>
          <span class="cell-main">{describeSchedule(window.schedule ?? '') ?? window.schedule}</span>
          <span class="cell-more">
            for {window.duration}, {window.timeZone || 'UTC'} ·{' '}
            <span class="code-font">{window.schedule}</span>
          </span>
        </>
      ),
    },
    {
      id: 'kind',
      label: 'Syncs',
      render: ({ window }) => (
        <ToneBadge tone={window.kind === 'deny' ? 'paused' : 'good'}>
          {window.kind === 'deny' ? 'Not allowed' : 'Allowed'}
        </ToneBadge>
      ),
    },
    {
      id: 'now',
      label: 'Now',
      render: ({ isActive }) => (isActive === undefined ? '' : isActive ? 'open' : 'closed'),
    },
    { id: 'targets', label: 'For', role: 'wide', render: ({ window }) => targetsOf(window) },
    {
      id: 'manual',
      label: 'By hand',
      role: 'wide',
      render: ({ window }) => (window.manualSync ? 'always' : ''),
    },
    {
      id: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      role: 'actions',
      render: ({ window, index }) =>
        canEdit && (
          <span class="row-actions">
            <IconButton
              label={`Edit window ${index + 1}`}
              icon="edit"
              onClick={() => openTabItem('editWindow', String(index))}
            />
            <IconButton
              label={`Delete window ${index + 1}`}
              icon="trash"
              onClick={() =>
                setRemoval({
                  title: 'Delete the sync window',
                  action: 'Delete',
                  text: `${window.kind === 'deny' ? 'Syncs are no longer forbidden' : 'Syncs are no longer allowed'} ${describeSchedule(window.schedule ?? '') ?? `at ${window.schedule}`}.`,
                  remove: () => replace(window),
                })
              }
            />
          </span>
        ),
    },
  ];
  return (
    <div class="stack">
      {rows.length === 0 ? (
        <Empty icon="clock" title="No sync windows" actions={create}>
          Applications of this project may sync at any time.
        </Empty>
      ) : (
        <>
          <p>{create}</p>
          <Table
            label="Sync windows"
            name="windows"
            columns={columns}
            rows={rows}
            keyOf={({ index }) => String(index)}
          />
        </>
      )}
      {(edited || isNew) && (
        <WindowDialog
          key={edited?.index ?? 'new'}
          window={edited?.window}
          onSave={async (window) => {
            await replace(edited?.window, window);
            notify('Saved the sync window');
          }}
          onClose={() => openTabItem(edited ? 'editWindow' : 'newWindow', undefined)}
        />
      )}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </div>
  );
}

const NEW_WINDOW: SyncWindow = { kind: 'deny', schedule: '0 22 * * *', duration: '8h', applications: ['*'] };

function WindowDialog({
  window: edited,
  onSave,
  onClose,
}: {
  window: SyncWindow | undefined;
  onSave: (window: SyncWindow) => Promise<void>;
  onClose: () => void;
}) {
  const [window, setWindow] = useState<SyncWindow>(edited ?? NEW_WINDOW);
  const { kind, schedule = '', duration = '', timeZone = '' } = window;
  const set = (changes: Partial<SyncWindow>): void => setWindow({ ...window, ...changes });
  const problem = (): string | undefined => {
    if (schedule.trim().split(/\s+/).length !== 5) return 'A schedule has five fields, such as 0 22 * * *';
    if (!/^(\d+(\.\d+)?(h|m|s))+$/.test(duration)) return 'Write the duration like 30m or 8h';
    if (targetsOf(window) === 'nothing') return 'Choose applications, namespaces or clusters';
    return undefined;
  };
  return (
    <FormDialog
      title={edited ? 'Edit the sync window' : 'New sync window'}
      action="Save"
      problem={problem()}
      onClose={onClose}
      onSubmit={() => onSave(window)}
    >
      <Choice<'allow' | 'deny'>
        label="Syncs in this window"
        value={kind === 'allow' ? 'allow' : 'deny'}
        options={[
          { value: 'deny', label: 'Forbid syncs' },
          { value: 'allow', label: 'Allow syncs' },
        ]}
        onChange={(value) => set({ kind: value })}
      />
      {kind === 'allow' && (
        <p class="field-hint">Outside of all windows that allow syncs, the applications do not sync.</p>
      )}
      <div class="field-row">
        <TextField
          label="Schedule"
          hint={describeSchedule(schedule) ?? 'Minute, hour, day, month and day of the week, as in cron'}
          value={schedule}
          data-autofocus
          onChange={(value) => set({ schedule: value })}
        />
        <TextField
          label="Duration"
          hint="Such as 30m or 8h"
          value={duration}
          onChange={(value) => set({ duration: value })}
        />
      </div>
      <TextField
        label="Time zone"
        placeholder="UTC"
        value={timeZone}
        suggestions={Intl.supportedValuesOf('timeZone')}
        onChange={(value) => set({ timeZone: value })}
      />
      <TextsEditor
        title="Applications"
        hint="Names. * is any text"
        itemName="application"
        value={window.applications}
        onChange={(applications) => set({ applications })}
      />
      <TextsEditor
        title="Namespaces"
        itemName="namespace"
        value={window.namespaces}
        onChange={(namespaces) => set({ namespaces })}
      />
      <TextsEditor
        title="Clusters"
        itemName="cluster"
        value={window.clusters}
        onChange={(clusters) => set({ clusters })}
      />
      <FieldGroup title="Rules">
        <CheckField
          label="Only what fits all of them"
          hint="Otherwise it is enough that the application, its namespace or its cluster fits"
          checked={window.andOperator ?? false}
          onChange={(andOperator) => set({ andOperator })}
        />
        <CheckField
          label="People may always sync by hand"
          checked={window.manualSync ?? false}
          onChange={(manualSync) => set({ manualSync })}
        />
      </FieldGroup>
    </FormDialog>
  );
}
