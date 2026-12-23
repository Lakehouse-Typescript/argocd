/** One application: its state, its resources, and what can be done with it. */
import { useMemo, useState } from 'preact/hooks';
import type {
  Application,
  ApplicationCondition,
  ApplicationTree,
  ApplicationWatchEvent,
} from '../../api/types.ts';
import { isArgoError } from '../../errors.ts';
import type { ApplicationSyncWindowsResponse, LinksResponse } from '../../rpc/messages.ts';
import { refresh } from '../actions.tsx';
import { api, linkTo, location, notify, notifyError, setParameters } from '../browser.tsx';
import { useFollowed, useLoaded, useStore, useTitle } from '../hooks.tsx';
import { lazy } from '../lazy.tsx';
import {
  comparedRevisions,
  describeRevision,
  healthOf,
  isAutoSynced,
  isBusy,
  isRefreshing,
  operationOf,
  type Severity,
  severityOf,
  sourcesOf,
  syncStatusOf,
} from '../lib/application.ts';
import { loadAndFollow } from '../lib/follow.ts';
import { externalLinks, isHash, safeUrl } from '../lib/links.ts';
import { path } from '../lib/request.ts';
import { Button, Link, Menu, type MenuItem, RelativeTime, Tabs } from '../parts/controls.tsx';
import { Empty, LoadError, Loading, Notice } from '../parts/feedback.tsx';
import { HealthBadge, OperationBadge, SyncBadge, ToneBadge } from '../parts/status.tsx';
import { ResourcesTab } from './application-resources.tsx';
import { DeleteApplicationDialog } from './delete-application.tsx';
import { OperationDialog } from './operation.tsx';
import { RevisionLine } from './revision.tsx';

const ChangesTab = lazy(() => import('./application-changes.tsx').then((module) => module.ChangesTab));
const HistoryTab = lazy(() => import('./application-history.tsx').then((module) => module.HistoryTab));
const EventsTab = lazy(() => import('./events.tsx').then((module) => module.ApplicationEvents));
const ConfigurationTab = lazy(() =>
  import('./application-configuration.tsx').then((module) => module.ConfigurationTab),
);
const SyncDialog = lazy(() => import('./sync.tsx').then((module) => module.SyncDialog));

const PAGES = ['resources', 'changes', 'history', 'events', 'configuration'] as const;
type Page = (typeof PAGES)[number];

/** The tab of an address. Addresses of the original open the tab that shows the same. */
function pageOf(search: URLSearchParams): Page {
  const page = PAGES.find((item) => item === search.get('page'));
  if (page) return page;
  if (search.get('rollback')) return 'history';
  return search.get('node')?.startsWith('argoproj.io/Application/') && search.get('appRoot') !== 'false'
    ? 'configuration'
    : 'resources';
}

interface AddressProps {
  name: string;
  namespace: string | undefined;
}

/** Follows one application. Undefined until it is loaded. */
function useApplication({ name, namespace }: AddressProps) {
  const [application, setApplication] = useState<Application>();
  const [isDeleted, setDeleted] = useState(false);
  const query = { appNamespace: namespace };
  async function* open(signal: AbortSignal): AsyncGenerator<ApplicationWatchEvent> {
    const current = await api.get<Application>(path`/v1/applications/${name}`, { query, signal });
    yield { type: 'MODIFIED', application: current };
    yield* api.stream<ApplicationWatchEvent>('/v1/stream/applications', {
      query: { ...query, name, resourceVersion: current.metadata.resourceVersion },
      signal,
    });
  }
  const error = useFollowed(
    open,
    ({ type, application: next }) => {
      if (type === 'DELETED') setDeleted(true);
      else setApplication(next);
    },
    [name, namespace],
  );
  return { application, error, isDeleted, setApplication };
}

/** Follows the tree of the resources of an application. */
function useTree({ name, namespace }: AddressProps, isKnown: boolean) {
  const [tree, setTree] = useState<ApplicationTree>();
  async function* open(signal: AbortSignal): AsyncGenerator<ApplicationTree> {
    // An unknown application has no tree; the request for it would hide the reason.
    if (!isKnown) return;
    const query = { appNamespace: namespace };
    yield* loadAndFollow(
      (attempt) =>
        api.get<ApplicationTree>(path`/v1/applications/${name}/resource-tree`, { query, signal: attempt }),
      (attempt) =>
        api.stream<ApplicationTree>(path`/v1/stream/applications/${name}/resource-tree`, {
          query,
          signal: attempt,
        }),
      signal,
    );
  }
  const error = useFollowed(open, setTree, [name, namespace, isKnown]);
  return { tree, error };
}

export function ApplicationView({ name, namespace }: AddressProps) {
  useTitle(name);
  const { search } = useStore(location);
  const { application, error, isDeleted, setApplication } = useApplication({ name, namespace });
  const { tree, error: treeError } = useTree({ name, namespace }, application !== undefined);
  const page = pageOf(search);
  if (isDeleted)
    return (
      <Empty
        isPage
        icon="trash"
        title={`${name} was deleted`}
        actions={
          <Link class="button button-normal" to="applications">
            Go to the applications
          </Link>
        }
      />
    );
  if (!application)
    return (
      <>
        <Breadcrumbs name={name} />
        <h1 tabIndex={-1}>{name}</h1>
        {error === undefined ? (
          <Loading label={`Loading ${name}`} />
        ) : (
          <LoadError
            error={error}
            title={
              isArgoError(error, 'PERMISSION_DENIED') || isArgoError(error, 'NOT_FOUND')
                ? `There is no application ${name} here`
                : `Cannot load ${name}`
            }
            onRetry={() => window.location.reload()}
          />
        )}
      </>
    );
  const drifted = (application.status?.resources ?? []).filter(
    ({ status, requiresPruning }) => status === 'OutOfSync' || requiresPruning,
  ).length;
  const to = (target: Page): string =>
    linkTo({ view: 'application', name, namespace }, target === 'resources' ? {} : { page: target });
  return (
    <div class={`application page-${page}`}>
      <Header application={application} onChange={setApplication} />
      <Conditions conditions={application.status?.conditions ?? []} areOpen={search.has('conditions')} />
      <StatusStrip application={application} drifted={drifted} />
      <Tabs
        label="Parts of the application"
        current={page}
        tabs={[
          { id: 'resources', label: 'Resources', to: to('resources') },
          { id: 'changes', label: 'Changes', to: to('changes'), badge: drifted || undefined },
          { id: 'history', label: 'History', to: to('history') },
          { id: 'events', label: 'Events', to: to('events') },
          { id: 'configuration', label: 'Configuration', to: to('configuration') },
        ]}
      />
      <div class="application-content">
        {page === 'resources' && <ResourcesTab application={application} tree={tree} treeError={treeError} />}
        {page === 'changes' && <ChangesTab application={application} />}
        {page === 'history' && <HistoryTab application={application} />}
        {page === 'events' && <EventsTab application={application} />}
        {page === 'configuration' && <ConfigurationTab application={application} onSaved={setApplication} />}
      </div>
      <ApplicationDialogs application={application} search={search} />
    </div>
  );
}

/** The dialogs that an address can open. */
function ApplicationDialogs({ application, search }: { application: Application; search: URLSearchParams }) {
  const deploy = search.get('deploy');
  const close = (name: string) => () => setParameters({ [name]: undefined }, { replace: true });
  return (
    <>
      {deploy && (
        <SyncDialog
          application={application}
          resources={deploy === 'all' ? undefined : new Set(deploy.split(','))}
          onClose={close('deploy')}
        />
      )}
      {search.get('delete') && (
        <DeleteApplicationDialog application={application} onClose={close('delete')} />
      )}
      {search.get('operation') && application.status?.operationState && (
        <OperationDialog
          application={application}
          state={application.status.operationState}
          onClose={close('operation')}
        />
      )}
    </>
  );
}

const Breadcrumbs = ({ name }: { name: string }) => (
  <nav class="breadcrumbs" aria-label="Path">
    <Link to="applications">Applications</Link>
    <span aria-hidden="true">/</span>
    <span aria-current="page">{name}</span>
  </nav>
);

function Header({
  application,
  onChange,
}: {
  application: Application;
  onChange: (application: Application) => void;
}) {
  const { name = '', namespace } = application.metadata;
  const [links, setLinks] = useState<readonly MenuItem[]>([]);
  const doRefresh = (kind: 'normal' | 'hard') => () => {
    refresh(application, kind).then(onChange, (error: unknown) =>
      notifyError(`${name} was not refreshed`, error),
    );
  };
  // The links are made by templates of the administrator, which may take a while. They are asked for on demand.
  const loadLinks = (): void => {
    api
      .get<LinksResponse>(path`/v1/applications/${name}/links`, { query: { namespace } })
      .then(({ items = [] }) =>
        setLinks(
          items.flatMap(({ title, url, description }): MenuItem[] => {
            const safe = safeUrl(url);
            return safe ? [{ label: title, icon: 'external', url: safe, hint: description }] : [];
          }),
        ),
      )
      .catch(() => setLinks([]));
  };
  const urls = externalLinks(application.status?.summary?.externalURLs);
  const items: MenuItem[] = [
    { label: 'Edit configuration', icon: 'edit', onSelect: () => setParameters({ page: 'configuration' }) },
    {
      label: 'Copy the name',
      icon: 'copy',
      onSelect: () => {
        navigator.clipboard?.writeText(name).then(
          () => notify('Copied'),
          () => undefined,
        );
      },
    },
    ...links,
    { label: 'Delete…', icon: 'trash', isDangerous: true, onSelect: () => setParameters({ delete: 'true' }) },
  ];
  return (
    <header class="view-header application-header">
      <div>
        <Breadcrumbs name={name} />
        <h1 tabIndex={-1}>{name}</h1>
        {urls.length > 0 && (
          <p class="inline">
            {urls.slice(0, 4).map(({ title, url }) => (
              <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                {title}
              </a>
            ))}
          </p>
        )}
      </div>
      <div class="view-actions">
        <Menu
          label="Refresh"
          icon="refresh"
          text="Refresh"
          isBusy={isRefreshing(application)}
          items={[
            { label: 'Refresh', hint: 'Compares again with the source', onSelect: doRefresh('normal') },
            {
              label: 'Hard refresh',
              hint: 'Also generates the manifests again',
              onSelect: doRefresh('hard'),
            },
          ]}
        />
        <Button look="primary" icon="sync" onClick={() => setParameters({ deploy: 'all' })}>
          Sync
        </Button>
        <Menu label="More actions" icon="more" items={items} onOpen={loadLinks} />
      </div>
    </header>
  );
}

const SEVERITY_ORDER: readonly Severity[] = ['error', 'warning', 'info'];

/** What the controller complains about. */
function Conditions({
  conditions,
  areOpen,
}: {
  conditions: readonly ApplicationCondition[];
  areOpen: boolean;
}) {
  const [isLong, setLong] = useState(areOpen);
  if (conditions.length === 0) return null;
  const sorted = [...conditions].sort(
    (a, b) => SEVERITY_ORDER.indexOf(severityOf(a)) - SEVERITY_ORDER.indexOf(severityOf(b)),
  );
  const shown = isLong ? sorted : sorted.slice(0, 2);
  return (
    <section class="conditions stack" aria-label="Conditions">
      {shown.map((condition) => (
        <Notice
          key={`${condition.type} ${condition.message}`}
          severity={severityOf(condition)}
          title={
            <>
              {/* Words in names like OrphanedResourceWarning are easier to read apart. */}
              {condition.type.replace(/([a-z])([A-Z])/g, '$1 $2')}{' '}
              <small class="muted">
                <RelativeTime time={condition.lastTransitionTime} />
              </small>
            </>
          }
        >
          <div class="long-text condition-text">{condition.message}</div>
        </Notice>
      ))}
      {sorted.length > shown.length && (
        <p>
          <Button look="quiet" onClick={() => setLong(true)}>
            Show {sorted.length - shown.length} more
          </Button>
        </p>
      )}
    </section>
  );
}

/** The state of the application in four sentences. */
function StatusStrip({ application, drifted }: { application: Application; drifted: number }) {
  const { status, spec } = application;
  const state = status?.operationState;
  const sources = sourcesOf(spec);
  const [revision] = comparedRevisions(application);
  // The commit itself is described below.
  const hasDetails = sources.length === 1 && revision !== undefined && isHash(revision);
  return (
    <section class="status-strip" aria-label="Status">
      <div>
        <h2>Health</h2>
        <HealthBadge status={healthOf(application)} />
        <p class="muted">
          {status?.health?.message || (
            <>
              since <RelativeTime time={status?.health?.lastTransitionTime} />
            </>
          )}
        </p>
      </div>
      <div>
        <h2>Sync</h2>
        <span class="inline">
          <SyncBadge status={syncStatusOf(application)} />
          <span class="muted">
            {syncStatusOf(application) === 'Synced' ? 'to' : 'from'}{' '}
            <span class="code-font">{describeRevision(application, hasDetails)}</span>
            {sources.length > 1 && ` and ${sources.length - 1} more`}
          </span>
        </span>
        <p class="muted">
          {drifted > 0 && `${drifted} ${drifted === 1 ? 'resource differs' : 'resources differ'} · `}
          {isAutoSynced(spec) ? 'syncs automatically' : 'syncs by hand'}
        </p>
        {hasDetails && <RevisionLine application={application} revision={revision} index={0} />}
      </div>
      <div>
        <h2>Last sync</h2>
        {state ? (
          <>
            <span class="inline">
              <OperationBadge summary={operationOf(application)} />
              <span class="muted">
                <RelativeTime time={state.finishedAt ?? state.startedAt} />
              </span>
            </span>
            <p class="muted clipped" title={state.message}>
              {state.message}
            </p>
            <Button look="quiet" class="strip-button" onClick={() => setParameters({ operation: 'true' })}>
              {isBusy(application) ? 'Follow' : 'Details'}
            </Button>
          </>
        ) : (
          <OperationBadge summary={operationOf(application)} />
        )}
      </div>
      <SyncWindows application={application} />
    </section>
  );
}

/** Says when windows of the project keep the application from syncing. */
function SyncWindows({ application }: { application: Application }) {
  const { name = '', namespace } = application.metadata;
  const phase = application.status?.operationState?.phase;
  const { data } = useLoaded(
    (signal) =>
      api.get<ApplicationSyncWindowsResponse>(path`/v1/applications/${name}/syncwindows`, {
        query: { appNamespace: namespace },
        signal,
      }),
    [name, namespace, phase, application.spec.project],
  );
  const { assignedWindows = [], activeWindows = [], canSync = true } = data ?? {};
  const isDenied = activeWindows.some(({ kind }) => kind === 'deny');
  const state = useMemo(() => {
    if (assignedWindows.length === 0) return undefined;
    if (!canSync) return <ToneBadge tone="paused">Syncs are blocked</ToneBadge>;
    const isLimited = isDenied || activeWindows.length === 0;
    return isLimited ? (
      <ToneBadge tone="attention">Only syncs by hand</ToneBadge>
    ) : (
      <ToneBadge tone="good">Syncs are allowed</ToneBadge>
    );
  }, [data]);
  if (!state) return null;
  return (
    <div>
      <h2>Sync windows</h2>
      {state}
      <p class="muted">
        {activeWindows.length} of {assignedWindows.length} active ·{' '}
        <Link
          to={linkTo(
            { view: 'settings', section: 'projects', item: application.spec.project },
            { tab: 'windows' },
          )}
        >
          {application.spec.project}
        </Link>
      </p>
    </div>
  );
}
