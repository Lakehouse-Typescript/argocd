/** What the sections of the settings share. */
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { errorMessage } from '../../../errors.ts';
import { setParameters } from '../../browser.tsx';
import { type Loaded, useAction } from '../../hooks.tsx';
import { parseSpan } from '../../lib/time.ts';
import { Button, CopyButton, Link } from '../../parts/controls.tsx';
import { Await, ConfirmDialog, Dialog, Empty, Notice } from '../../parts/feedback.tsx';
import { SearchField, SelectField, TextField } from '../../parts/form.tsx';
import { type Column, Table } from '../../parts/table.tsx';

/** The title of a section with what can be done there. */
export const SectionHeader = ({ title, children }: { title: string; children?: ComponentChildren }) => (
  <header class="view-header">
    <div>
      <nav class="breadcrumbs" aria-label="Where you are">
        <Link to="settings">Settings</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{title}</span>
      </nav>
      <h1 tabIndex={-1}>{title}</h1>
    </div>
    <div class="view-actions">{children}</div>
  </header>
);

/** A table that is loaded once and can be searched. */
export function SearchableList<T>({
  loaded,
  what,
  name,
  columns,
  keyOf,
  textOf,
  empty,
}: {
  loaded: Loaded<readonly T[]>;
  /** As in "Cannot load the clusters". */
  what: string;
  /** Class for the widths of the columns. */
  name: string;
  columns: readonly Column<T>[];
  keyOf: (row: T) => string;
  /** The text that is searched. */
  textOf: (row: T) => string;
  empty: ComponentChildren;
}) {
  const [search, setSearch] = useState('');
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return (
    <Await loaded={loaded} what={what}>
      {(all) => {
        if (all.length === 0) return empty;
        const rows = all.filter((row) => {
          const text = textOf(row).toLowerCase();
          return words.every((word) => text.includes(word));
        });
        return (
          <>
            {all.length > 5 && (
              <div class="toolbar">
                <SearchField label={`Search ${what}`} value={search} onChange={setSearch} />
              </div>
            )}
            {rows.length === 0 ? (
              <Empty icon="search" title="Nothing fits the search" />
            ) : (
              <Table label={what} name={name} columns={columns} rows={rows} keyOf={keyOf} />
            )}
          </>
        );
      }}
    </Await>
  );
}

const LIFETIMES = [
  { value: '', label: 'Never' },
  { value: '1d', label: 'In 1 day' },
  { value: '7d', label: 'In 7 days' },
  { value: '30d', label: 'In 30 days' },
  { value: '90d', label: 'In 90 days' },
  { value: '365d', label: 'In 1 year' },
  { value: 'other', label: 'At another time' },
] as const;

/** Asks for a new token and shows it. The server tells it only this once. */
export function NewTokenDialog({
  title,
  create,
  onClose,
}: {
  title: string;
  create: (request: { id: string; expiresIn: number }) => Promise<string>;
  onClose: () => void;
}) {
  const [id, setId] = useState('');
  const [lifetime, setLifetime] = useState<string>('30d');
  const [other, setOther] = useState('12h');
  const [token, setToken] = useState<string>();
  if (token !== undefined)
    return (
      <Dialog
        title="The new token"
        size="small"
        onClose={onClose}
        footer={
          <Button look="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div class="stack">
          <Notice severity="warning">Copy it now. It cannot be shown again.</Notice>
          <pre class="plain-code token">{token}</pre>
          <p>
            <CopyButton text={token} label="Copy the token" />
          </p>
        </div>
      </Dialog>
    );
  const span = lifetime === 'other' ? other : lifetime;
  const seconds = span === '' ? 0 : parseSpan(span);
  return (
    <FormDialog
      title={title}
      action="Create the token"
      problem={seconds === undefined ? 'Write the time like 12h or 30d' : undefined}
      onClose={onClose}
      staysOpen
      onSubmit={async () => setToken(await create({ id: id.trim(), expiresIn: seconds ?? 0 }))}
    >
      <TextField
        label="Name"
        hint="Optional. Helps to find the token later"
        value={id}
        data-autofocus
        onChange={setId}
      />
      <SelectField label="Expires" value={lifetime} options={LIFETIMES} onChange={setLifetime} />
      {lifetime === 'other' && (
        <TextField label="After" hint="For example 12h, 45d or 1d 6h" value={other} onChange={setOther} />
      )}
    </FormDialog>
  );
}

/** A form in a dialog. It says what is missing only after the first try. */
export function FormDialog({
  title,
  action,
  size = 'medium',
  problem,
  onSubmit,
  onClose,
  staysOpen = false,
  children,
}: {
  title: string;
  action: string;
  size?: 'small' | 'medium' | 'large' | 'side';
  problem: string | undefined;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  staysOpen?: boolean;
  children: ComponentChildren;
}) {
  const [wasSent, setSent] = useState(false);
  const { isRunning, error, run } = useAction();
  const submit = (): void => {
    setSent(true);
    if (problem !== undefined) return;
    run(async () => {
      await onSubmit();
      if (!staysOpen) onClose();
    });
  };
  return (
    <Dialog
      title={title}
      size={size}
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" look="primary" isBusy={isRunning}>
            {action}
          </Button>
        </>
      }
    >
      <div class="stack">
        {error !== undefined && (
          <Notice severity="error" title="That did not work">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
        {wasSent && problem !== undefined && <Notice severity="error">{problem}</Notice>}
        {children}
      </div>
    </Dialog>
  );
}

/** What is asked before something is taken away. */
export interface Removal {
  readonly title: string;
  readonly action: string;
  readonly text: string;
  readonly typed?: string;
  readonly remove: () => Promise<void>;
}

export const RemovalDialog = ({ removal, onClose }: { removal: Removal; onClose: () => void }) => (
  <ConfirmDialog
    title={removal.title}
    action={removal.action}
    typed={removal.typed}
    onConfirm={removal.remove}
    onClose={onClose}
  >
    <p>{removal.text}</p>
  </ConfirmDialog>
);

/** Closes what a parameter of the address has opened. */
export const closeParameter = (name: string) => (): void => setParameters({ [name]: undefined });
