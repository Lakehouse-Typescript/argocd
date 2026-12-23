/** Everything about one resource, next to the tree. */
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Application, ResourceAction, ResourceDiff } from '../../api/types.ts';
import { getArray, getObject, getString, type JsonObject } from '../../json/index.ts';
import {
  location,
  notify,
  notifyError,
  preferences,
  setParameters,
  setPreferences,
  settings,
} from '../browser.tsx';
import { type Loaded, useCan, useLoaded, useStore, useTabInSight } from '../hooks.tsx';
import { lazy } from '../lazy.tsx';
import { rbacName } from '../lib/application.ts';
import { hasLogs } from '../lib/kinds.ts';
import { externalLinks } from '../lib/links.ts';
import { comparedManifests, manifestText, readManifest } from '../lib/manifest.ts';
import type { Resource } from '../lib/resource-tree.ts';
import { CodeView, DiffOptions, DiffView } from '../parts/code.tsx';
import {
  Button,
  Choice,
  CopyButton,
  ExternalLink,
  IconButton,
  Menu,
  type MenuItem,
  RelativeTime,
} from '../parts/controls.tsx';
import { Await, ConfirmDialog, Empty } from '../parts/feedback.tsx';
import { CheckField, SelectField, TextField } from '../parts/form.tsx';
import { HealthBadge, SyncBadge } from '../parts/status.tsx';
import {
  deleteResource,
  getLiveManifest,
  getManagedResource,
  listActions,
  listLinks,
  runAction,
} from '../resource-api.tsx';

const LogsView = lazy(() => import('./logs.tsx').then((module) => module.LogsView));
const TerminalView = lazy(() => import('./terminal.tsx').then((module) => module.TerminalView));
const ResourceEvents = lazy(() => import('./events.tsx').then((module) => module.ResourceEvents));
const ManifestEditor = lazy(() => import('./manifest-editor.tsx').then((module) => module.ManifestEditor));

type Tab = 'summary' | 'manifest' | 'diff' | 'events' | 'logs' | 'terminal';
const TAB_LABELS: Readonly<Record<Tab, string>> = {
  summary: 'Summary',
  manifest: 'Manifest',
  diff: 'Diff',
  events: 'Events',
  logs: 'Logs',
  terminal: 'Terminal',
};

interface PanelProps {
  application: Application;
  resource: Resource;
}

/** The names of the containers of a pod or of the pods that a workload makes. */
export function containersOf(live: JsonObject | undefined): string[] {
  const spec = getObject(live, 'spec', 'template', 'spec') ?? getObject(live, 'spec');
  return ['containers', 'initContainers', 'ephemeralContainers'].flatMap((field) =>
    getArray(spec, field).flatMap((container) => getString(container, 'name') || []),
  );
}

export function ResourcePanel({
  application,
  resource,
  container,
  onClose,
}: PanelProps & { container: number; onClose: () => void }) {
  const { search } = useStore(location);
  const [isWide, setWide] = useState(false);
  const { kind, name, resourceVersion, uid, status, sync } = resource;
  const live = useLoaded(
    (signal) =>
      uid === undefined ? Promise.resolve(undefined) : getLiveManifest(application, resource, signal),
    [resourceVersion, uid],
  );
  const isManaged = status !== undefined;
  const managed = useLoaded(
    (signal) => (isManaged ? getManagedResource(application, resource, signal) : Promise.resolve(undefined)),
    [resourceVersion, sync, application.status?.sync?.revision, application.status?.reconciledAt],
  );
  const object = readManifest(live.data);
  const containers = containersOf(object);
  const canExec = useCan('exec', 'create', rbacName(application));
  const tabs: Tab[] = [
    'summary',
    'manifest',
    ...(isManaged ? (['diff'] as const) : []),
    ...(uid === undefined ? [] : (['events'] as const)),
    ...(uid !== undefined && hasLogs(kind) ? (['logs'] as const) : []),
    ...(uid !== undefined && kind === 'Pod' && settings().execEnabled && canExec
      ? (['terminal'] as const)
      : []),
  ];
  const wanted = search.get('tab');
  const tab = tabs.find((item) => item === (wanted === 'exec' ? 'terminal' : wanted)) ?? 'summary';
  const heading = useRef<HTMLHeadingElement>(null);
  const tabRow = useTabInSight<HTMLDivElement>(tab);
  // Before the browser draws the panel, because hidden elements lose the focus.
  useLayoutEffect(() => {
    const before = document.activeElement;
    // On phones the panel covers the page, so whoever opens it has to land in it.
    if (window.matchMedia('(max-width: 1000px)').matches) heading.current?.focus();
    return () => {
      // The page below can only take the focus when the panel is gone. Then the browser has moved it to the body.
      setTimeout(() => {
        if (document.activeElement === document.body && before instanceof HTMLElement)
          before.focus({ preventScroll: true });
      });
    };
  }, []);
  const setTab = (next: Tab): void =>
    setParameters({ tab: next === 'summary' ? undefined : next }, { replace: true });
  return (
    <aside
      class={`panel${isWide ? ' is-wide' : ''}`}
      aria-label={`${kind} ${name}`}
      onKeyDown={(event) => {
        // Programs in a terminal need the key themselves.
        if (event.key === 'Escape' && !event.defaultPrevented && tab !== 'terminal') onClose();
      }}
    >
      <header class="panel-header">
        <div>
          <p class="muted">
            {kind}
            {resource.namespace && ` in ${resource.namespace}`}
          </p>
          <h2 ref={heading} tabIndex={-1}>
            {name}
          </h2>
        </div>
        <span class="panel-tools">
          <CopyButton text={name} label="Copy the name" />
          <PanelMenu application={application} resource={resource} onDeleted={onClose} />
          <span class="wide-only">
            <IconButton
              label={isWide ? 'Make the panel narrow' : 'Make the panel wide'}
              icon={isWide ? 'chevronRight' : 'chevronLeft'}
              aria-pressed={isWide}
              onClick={() => setWide(!isWide)}
            />
          </span>
          <IconButton label="Close the panel" icon="close" onClick={onClose} />
        </span>
      </header>
      <div
        ref={tabRow}
        class="tabs"
        role="tablist"
        aria-label={`Parts of ${kind} ${name}`}
        onKeyDown={moveBetweenTabs}
      >
        {tabs.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            id={`tab-${item}`}
            aria-selected={item === tab}
            aria-controls="panel-content"
            tabIndex={item === tab ? 0 : -1}
            onClick={() => setTab(item)}
          >
            {TAB_LABELS[item]}
            {item === 'diff' && sync === 'OutOfSync' && <span class="tab-dot" title="Out of sync" />}
          </button>
        ))}
      </div>
      <div
        class={`panel-content panel-${tab}`}
        role="tabpanel"
        id="panel-content"
        aria-labelledby={`tab-${tab}`}
      >
        {tab === 'summary' && <Summary application={application} resource={resource} live={object} />}
        {tab === 'manifest' && (
          <Manifests application={application} resource={resource} live={live} managed={managed} />
        )}
        {tab === 'diff' && <Diff managed={managed} />}
        {tab === 'events' && <ResourceEvents application={application} resource={resource} />}
        {tab === 'logs' && (
          <Await loaded={live} what="the containers">
            {() => (
              <LogsView
                application={application}
                resource={resource}
                containers={containers}
                initial={search.get('container') ?? containers[container] ?? ''}
              />
            )}
          </Await>
        )}
        {tab === 'terminal' && (
          <Await loaded={live} what="the containers">
            {() => <TerminalView application={application} resource={resource} containers={containers} />}
          </Await>
        )}
      </div>
    </aside>
  );
}

/** Moves between tabs with the arrow keys, as people expect of tabs. */
export function moveBetweenTabs(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (step === 0) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')];
  const index = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  const next = tabs[(index + step + tabs.length) % tabs.length];
  event.preventDefault();
  next?.focus();
  next?.click();
}

/** Actions of the resource, a sync of it alone, and its deletion. */
function PanelMenu({ application, resource, onDeleted }: PanelProps & { onDeleted: () => void }) {
  const [actions, setActions] = useState<readonly ResourceAction[]>([]);
  const [dialog, setDialog] = useState<'delete' | ResourceAction | undefined>();
  const isLive = resource.uid !== undefined;
  const load = (): void => {
    if (isLive)
      listActions(application, resource).then(setActions, (error: unknown) =>
        notifyError('The actions of this resource cannot be loaded', error),
      );
  };
  const items: MenuItem[] = [
    ...(resource.status
      ? [
          {
            label: 'Sync this resource…',
            icon: 'sync',
            onSelect: () => setParameters({ deploy: resource.key }),
          } as const,
        ]
      : []),
    ...actions.map(
      (action): MenuItem => ({
        label: action.displayName || titleOf(action.name ?? ''),
        icon: 'play',
        isDisabled: action.disabled ?? false,
        onSelect: () => setDialog(action),
      }),
    ),
    ...(isLive
      ? [
          {
            label: 'Delete…',
            icon: 'trash',
            isDangerous: true,
            onSelect: () => setDialog('delete'),
          } as const,
        ]
      : []),
  ];
  const close = (): void => setDialog(undefined);
  return (
    <>
      <Menu label="Actions for this resource" icon="more" look="quiet" items={items} onOpen={load} />
      {dialog === 'delete' && (
        <DeleteDialog application={application} resource={resource} onClose={close} onDeleted={onDeleted} />
      )}
      {typeof dialog === 'object' && (
        <ActionDialog application={application} resource={resource} action={dialog} onClose={close} />
      )}
    </>
  );
}

/** Names of actions are written like `create-job`. */
const titleOf = (name: string): string => {
  const words = name.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function ActionDialog({
  application,
  resource,
  action,
  onClose,
}: PanelProps & { action: ResourceAction; onClose: () => void }) {
  const names = (action.params ?? []).flatMap(({ name }) => name ?? []);
  const [values, setValues] = useState<ReadonlyMap<string, string>>(new Map());
  const title = action.displayName || titleOf(action.name ?? '');
  const run = async (): Promise<void> => {
    const parameters = names.map((name) => ({ name, value: values.get(name) ?? '' }));
    await runAction(application, resource, action.name ?? '', parameters);
    notify(`${title}: done`);
  };
  return (
    <ConfirmDialog
      title={`${title} ${resource.name}?`}
      action={title}
      look="primary"
      onConfirm={run}
      onClose={onClose}
    >
      <p>
        This changes the {resource.kind} in the cluster at once. The next sync may bring back what the source
        says.
      </p>
      {names.map((name) => (
        <TextField
          key={name}
          label={titleOf(name)}
          value={values.get(name) ?? ''}
          onChange={(value) => setValues(new Map(values).set(name, value))}
        />
      ))}
    </ConfirmDialog>
  );
}

const WAYS = [
  { value: 'foreground', label: 'With everything that belongs to it (foreground)' },
  { value: 'force', label: 'At once, without waiting for it to end (force)' },
  { value: 'orphan', label: 'Alone, and keep what belongs to it (orphan)' },
] as const;

function DeleteDialog({
  application,
  resource,
  onClose,
  onDeleted,
}: PanelProps & { onClose: () => void; onDeleted: () => void }) {
  const [way, setWay] = useState<string>('foreground');
  const { kind, name, status } = resource;
  const remove = async (): Promise<void> => {
    await deleteResource(application, resource, { force: way === 'force', orphan: way === 'orphan' });
    notify(`Deleting ${kind} ${name}`);
    onDeleted();
  };
  return (
    <ConfirmDialog
      title={`Delete ${kind} ${name}`}
      action="Delete"
      // What a controller makes, such as a pod, comes back by itself. What a source describes is missing until a sync.
      typed={status ? name : undefined}
      onConfirm={remove}
      onClose={onClose}
    >
      <SelectField label="How" value={way} options={WAYS} onChange={setWay} />
    </ConfirmDialog>
  );
}

const Fact = ({ name, children }: { name: string; children: ComponentChildren }) =>
  children ? (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  ) : null;

function Summary({ application, resource, live }: PanelProps & { live: JsonObject | undefined }) {
  const { group, version, kind, createdAt, health, sync, images, info, status, isOrphan } = resource;
  const { data: links = [] } = useLoaded((signal) => listLinks(application, resource, signal), []);
  const all = [...externalLinks(resource.links), ...links];
  const hidden = new Set(['Containers', 'Status Reason']);
  return (
    <div class="stack">
      <dl class="facts">
        <Fact name="Health">
          {health?.status && (
            <>
              <HealthBadge status={health.status} />
              {health.message && <p class="long-text muted">{health.message}</p>}
            </>
          )}
        </Fact>
        <Fact name="Sync">
          {sync && (
            <>
              <SyncBadge status={sync} />
              {status?.requiresPruning && (
                <p class="muted">No longer in the source. A sync with prune deletes it.</p>
              )}
            </>
          )}
        </Fact>
        <Fact name="Belongs to">{isOrphan && 'no application'}</Fact>
        <Fact name="Type">
          <span class="code-font">
            {[group, version].filter(Boolean).join('/')} {kind}
          </span>
        </Fact>
        <Fact name="Created">{createdAt && <RelativeTime time={createdAt} />}</Fact>
        <Fact name="Sync wave">{status?.syncWave ? String(status.syncWave) : undefined}</Fact>
        {info
          .filter(({ name }) => !hidden.has(name ?? ''))
          .map(({ name = '', value }) => (
            <Fact key={name} name={name}>
              {value}
            </Fact>
          ))}
        <Fact name={images.length === 1 ? 'Image' : 'Images'}>
          {images.length > 0 && (
            <ul>
              {images.map((image) => (
                <li key={image} class="code-font">
                  {image}
                </li>
              ))}
            </ul>
          )}
        </Fact>
        <Fact name="Links">
          {all.length > 0 && (
            <ul>
              {all.map(({ title, url }) => (
                <li key={url}>
                  <ExternalLink url={url}>{title}</ExternalLink>
                </li>
              ))}
            </ul>
          )}
        </Fact>
      </dl>
      {kind === 'Pod' && <Containers live={live} />}
      <Pairs title="Labels" values={getObject(live, 'metadata', 'labels')} />
      <Pairs title="Annotations" values={getObject(live, 'metadata', 'annotations')} />
    </div>
  );
}

function Pairs({ title, values }: { title: string; values: JsonObject | undefined }) {
  const entries = Object.entries(values ?? {});
  if (entries.length === 0) return null;
  return (
    <details class="more" open={title === 'Labels'}>
      <summary>
        {title} <span class="count">{entries.length}</span>
      </summary>
      <dl class="pairs">
        {entries.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{String(value)}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** What each container of a pod does, and why it does not run. */
function Containers({ live }: { live: JsonObject | undefined }) {
  const statuses = ['initContainerStatuses', 'containerStatuses'].flatMap((field) =>
    getArray(live, 'status', field),
  );
  if (statuses.length === 0) return null;
  return (
    <section>
      <h3>Containers</h3>
      <ul class="containers">
        {statuses.map((status) => {
          const name = getString(status, 'name');
          const state = getObject(status, 'state') ?? {};
          const [phase = 'waiting'] = Object.keys(state);
          const reason = getString(state, phase, 'reason');
          const message = getString(state, phase, 'message');
          const code = getObject(state, phase)?.exitCode;
          const restarts = Number(getObject(status)?.restartCount ?? 0);
          return (
            <li key={name}>
              <p class="inline">
                <strong>{name}</strong>
                <span>
                  {titleOf(phase)}
                  {reason && `: ${reason}`}
                  {typeof code === 'number' && ` (exit code ${code})`}
                </span>
                {restarts > 0 && <span class="muted">{restarts} restarts</span>}
                <button
                  type="button"
                  class="link-button"
                  onClick={() => setParameters({ tab: 'logs', container: name })}
                >
                  Logs
                </button>
              </p>
              {message && <p class="long-text muted">{message}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Manifests({
  application,
  resource,
  live,
  managed,
}: PanelProps & { live: Loaded<string | undefined>; managed: Loaded<ResourceDiff | undefined> }) {
  const { hasManagedFields } = useStore(preferences);
  const isMissing = resource.uid === undefined;
  const [choice, setChoice] = useState<'live' | 'desired'>();
  const shown = choice ?? (isMissing ? 'desired' : 'live');
  const [isEditing, setEditing] = useState(false);
  const target = readManifest(managed.data?.targetState);
  const object = readManifest(live.data);
  if (isEditing && object)
    return (
      <ManifestEditor
        application={application}
        resource={resource}
        live={object}
        onClose={() => setEditing(false)}
      />
    );
  return (
    <div class="stack">
      <div class="inline">
        {resource.status && (
          <Choice<'live' | 'desired'>
            label="Which manifest"
            value={shown}
            options={[
              { value: 'live', label: 'Live' },
              { value: 'desired', label: 'Desired' },
            ]}
            onChange={setChoice}
          />
        )}
        {shown === 'live' && !isMissing && (
          <>
            <CheckField
              label="Managed fields"
              checked={hasManagedFields}
              onChange={(checked) => setPreferences({ hasManagedFields: checked })}
            />
            <Button icon="edit" onClick={() => setEditing(true)}>
              Edit
            </Button>
          </>
        )}
      </div>
      {shown === 'live' &&
        (isMissing ? (
          <Empty icon="search" title="It does not exist in the cluster" />
        ) : (
          <Await loaded={live} what="the live manifest">
            {() => <CodeView label="live manifest" text={manifestText(object, { hasManagedFields })} />}
          </Await>
        ))}
      {shown === 'desired' && (
        <Await
          loaded={{ ...managed, data: managed.isLoading && !managed.data ? undefined : (managed.data ?? {}) }}
          what="the desired manifest"
        >
          {() =>
            target ? (
              <CodeView label="desired manifest" text={manifestText(target)} />
            ) : (
              <Empty icon="trash" title="It is no longer in the source">
                A sync with prune deletes it from the cluster.
              </Empty>
            )
          }
        </Await>
      )}
    </div>
  );
}

function Diff({ managed }: { managed: Loaded<ResourceDiff | undefined> }) {
  const { hasManagedFields } = useStore(preferences);
  return (
    <div class="stack">
      <DiffOptions />
      <Await
        loaded={{ ...managed, data: managed.isLoading && !managed.data ? undefined : (managed.data ?? {}) }}
        what="the comparison"
      >
        {(resource) => {
          const { before, after } = comparedManifests(resource, { hasManagedFields });
          return <DiffView label="Live and desired state" before={before} after={after} />;
        }}
      </Await>
    </div>
  );
}
