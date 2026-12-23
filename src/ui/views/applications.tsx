/** The list of applications: search, filters, order, and changes to several at once. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { refresh, refreshAll } from '../actions.tsx';
import { useApplications } from '../application-list-store.tsx';
import {
  applicationLink,
  location,
  navigate,
  notifyError,
  preferences,
  replaceSearch,
  setPreferences,
} from '../browser.tsx';
import { useHotkey, usePhone, useStore, useTitle } from '../hooks.tsx';
import { lazy } from '../lazy.tsx';
import {
  clusterOf,
  describeRevision,
  healthOf,
  isRefreshing,
  keyOf,
  locationOf,
  operationOf,
  sourcesOf,
  syncStatusOf,
} from '../lib/application.ts';
import {
  type ApplicationQuery,
  countFilters,
  EMPTY_QUERY,
  parseQuery,
  type Selection,
  type SortKey,
  select,
  withFacet,
  writeQuery,
} from '../lib/application-filter.ts';
import { externalLinks } from '../lib/links.ts';
import {
  Button,
  Choice,
  ExternalLink,
  IconButton,
  Link,
  Menu,
  type MenuItem,
  RelativeTime,
  Spinner,
} from '../parts/controls.tsx';
import { Dialog, Empty, LoadError, Loading } from '../parts/feedback.tsx';
import { SearchField } from '../parts/form.tsx';
import { HealthBadge, HealthMark, OperationBadge, SyncBadge } from '../parts/status.tsx';
import { type Column, Table } from '../parts/table.tsx';
import { CardGrid } from '../parts/virtual-list.tsx';
import { FilterPanel } from './application-filters.tsx';

// Most visits only look at the list, so the dialogs are loaded when they are opened.
const CreateDialog = lazy(() => import('./create-application.tsx').then((module) => module.CreateDialog));
const SyncManyDialog = lazy(() => import('./sync.tsx').then((module) => module.SyncManyDialog));

const SORT_LABELS: Readonly<Record<SortKey, string>> = {
  name: 'Name',
  health: 'Health, worst first',
  sync: 'Sync status, out of sync first',
  project: 'Project',
  synced: 'Last sync, latest first',
  created: 'Creation, latest first',
};

const toggled = (set: ReadonlySet<string>, key: string): ReadonlySet<string> => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

export function ApplicationsView() {
  useTitle('Applications');
  const { items, isLoaded, error } = useApplications();
  const { search } = useStore(location);
  const { applicationView, favorites } = useStore(preferences);
  const query = useMemo(() => parseQuery(search), [search]);
  const marked = useMemo(() => new Set(favorites), [favorites]);
  const selection = useMemo(() => select(items.values(), query, marked), [items, query, marked]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<'filters' | 'sync' | undefined>();
  const isCreating = search.get('new') !== null;
  const searchField = useRef<HTMLInputElement>(null);
  useHotkey('/', () => searchField.current?.focus());
  const setQuery = (next: ApplicationQuery, options = { replace: true }): void =>
    replaceSearch(writeQuery(next, search), options);
  // Applications that are gone or filtered out must not be changed by accident.
  const chosenApplications = selection.applications.filter((application) => chosen.has(keyOf(application)));
  const setCreating = (isOpen: boolean): void => {
    const next = new URLSearchParams(search);
    if (isOpen) next.set('new', 'true');
    else next.delete('new');
    replaceSearch(next);
  };
  const filters = <FilterPanel query={query} counts={selection.counts} onChange={setQuery} />;
  const filterCount = countFilters(query);
  return (
    <>
      <header class="view-header">
        <h1 tabIndex={-1}>
          Applications {isLoaded && <CountLabel shown={selection.applications.length} total={items.size} />}
        </h1>
        <div class="view-actions">
          <Button
            icon="refresh"
            onClick={() => void refreshAll(selection.applications)}
            disabled={selection.applications.length === 0}
          >
            Refresh {filterCount > 0 || query.search ? 'shown' : 'all'}
          </Button>
          <Button look="primary" icon="add" onClick={() => setCreating(true)}>
            New application
          </Button>
        </div>
      </header>
      {error !== undefined && (
        <LoadError
          error={error}
          title="Cannot load the applications"
          onRetry={() => window.location.reload()}
        />
      )}
      <div class="toolbar">
        <DelayedSearch
          value={query.search}
          inputRef={searchField}
          onChange={(text) => setQuery({ ...query, search: text })}
        />
        <span class="filters-button">
          <Button icon="filter" onClick={() => setDialog('filters')}>
            Filters{filterCount > 0 ? ` (${filterCount})` : ''}
          </Button>
        </span>
        <Menu
          label={`Order: ${SORT_LABELS[query.sort]}`}
          icon={query.isDescending ? 'sortUp' : 'sortDown'}
          text={<span class="wide-only">{SORT_LABELS[query.sort].replace(/,.*/, '')}</span>}
          items={sortItems(query, setQuery)}
        />
        <Choice
          label="View"
          value={applicationView}
          options={[
            { value: 'table', label: 'Table', icon: 'table' },
            { value: 'tiles', label: 'Tiles', icon: 'tiles' },
          ]}
          onChange={(value) => setPreferences({ applicationView: value })}
        />
      </div>
      {!isLoaded && error === undefined && <Loading label="Loading the applications" />}
      {isLoaded && items.size === 0 && (
        <Empty
          icon="application"
          title="No applications yet"
          actions={
            <Button look="primary" icon="add" onClick={() => setCreating(true)}>
              New application
            </Button>
          }
        >
          An application connects a directory in a repository with a namespace in a cluster. You only see
          applications that you have access to.
        </Empty>
      )}
      {items.size > 0 && (
        <div class="with-filters">
          <aside class="filters" aria-label="Filters">
            {filters}
          </aside>
          <section class="results" aria-label="Applications">
            <HealthMeter selection={selection} query={query} onChange={setQuery} />
            {selection.applications.length === 0 ? (
              <Empty
                icon="filter"
                title="Nothing fits these filters"
                actions={
                  <Button
                    onClick={() =>
                      setQuery({ ...EMPTY_QUERY, sort: query.sort, isDescending: query.isDescending })
                    }
                  >
                    Clear search and filters
                  </Button>
                }
              />
            ) : applicationView === 'table' ? (
              <ApplicationTable
                applications={selection.applications}
                chosen={chosen}
                favorites={marked}
                onChoose={setChosen}
              />
            ) : (
              <CardGrid
                label="Applications"
                items={selection.applications}
                minWidth={300}
                rowHeight={196}
                keyOf={keyOf}
                render={(application) => (
                  <Tile
                    application={application}
                    isChosen={chosen.has(keyOf(application))}
                    isFavorite={marked.has(keyOf(application))}
                    onChoose={() => setChosen(toggled(chosen, keyOf(application)))}
                  />
                )}
              />
            )}
            {chosenApplications.length > 0 && (
              <section class="selection-bar" aria-label="Selected applications">
                <strong>{chosenApplications.length} selected</strong>
                <Button look="primary" icon="sync" onClick={() => setDialog('sync')}>
                  Sync
                </Button>
                <Button icon="refresh" onClick={() => void refreshAll(chosenApplications)}>
                  Refresh
                </Button>
                <Button look="quiet" onClick={() => setChosen(new Set())}>
                  Clear selection
                </Button>
              </section>
            )}
          </section>
        </div>
      )}
      {dialog === 'filters' && (
        <Dialog
          title="Filters"
          size="side"
          onClose={() => setDialog(undefined)}
          footer={
            <Button look="primary" onClick={() => setDialog(undefined)}>
              Show {selection.applications.length} applications
            </Button>
          }
        >
          {filters}
        </Dialog>
      )}
      {dialog === 'sync' && (
        <SyncManyDialog
          applications={chosenApplications}
          onClose={() => setDialog(undefined)}
          onDone={() => setChosen(new Set())}
        />
      )}
      {isCreating && <CreateDialog onClose={() => setCreating(false)} />}
    </>
  );
}

const CountLabel = ({ shown, total }: { shown: number; total: number }) => (
  <span class="heading-count" role="status">
    {shown === total ? total : `${shown} of ${total}`}
  </span>
);

function sortItems(query: ApplicationQuery, setQuery: (query: ApplicationQuery) => void): MenuItem[] {
  const keys = Object.keys(SORT_LABELS) as SortKey[];
  return [
    ...keys.map((sort) => ({
      label: SORT_LABELS[sort],
      isChecked: sort === query.sort,
      onSelect: () => setQuery({ ...query, sort, isDescending: false }),
    })),
    {
      label: 'Reverse the order',
      icon: query.isDescending ? 'sortDown' : 'sortUp',
      onSelect: () => setQuery({ ...query, isDescending: !query.isDescending }),
    },
  ];
}

/** Keeps what is typed, and tells the rest of the page after a short pause. */
function DelayedSearch({
  value,
  inputRef,
  onChange,
}: {
  value: string;
  inputRef: { current: HTMLInputElement | null };
  onChange: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (timer.current === undefined) setText(value);
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const change = (next: string): void => {
    setText(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      onChange(next);
    }, 120);
  };
  return (
    <SearchField
      label="Search applications"
      placeholder="Search name, project, repository, label…"
      title="Press / to search"
      inputRef={inputRef}
      value={text}
      onChange={change}
    />
  );
}

const HEALTH_ORDER = ['Healthy', 'Progressing', 'Suspended', 'Missing', 'Unknown', 'Degraded'] as const;

/** How many applications are in which state. Each part switches a filter. */
function HealthMeter({
  selection,
  query,
  onChange,
}: {
  selection: Selection;
  query: ApplicationQuery;
  onChange: (query: ApplicationQuery) => void;
}) {
  const counts = selection.counts.health;
  const wanted = query.wanted.health ?? [];
  const present = HEALTH_ORDER.filter((status) => (counts.get(status) ?? 0) > 0 || wanted.includes(status));
  const outOfSync = selection.counts.sync.get('OutOfSync') ?? 0;
  const wantsOutOfSync = query.wanted.sync?.includes('OutOfSync') ?? false;
  const toggle = (status: string): void =>
    onChange(
      withFacet(
        query,
        'health',
        wanted.includes(status) ? wanted.filter((item) => item !== status) : [...wanted, status],
      ),
    );
  return (
    <div class="meter">
      <div class="meter-bar" aria-hidden="true">
        {present.map((status) => (
          <span
            key={status}
            class={`meter-part health-${status}`}
            style={{ flexGrow: counts.get(status) ?? 0 }}
          />
        ))}
      </div>
      <fieldset class="meter-legend">
        <legend class="hidden">Filter by status</legend>
        {present.map((status) => (
          <button
            key={status}
            type="button"
            aria-pressed={wanted.includes(status)}
            onClick={() => toggle(status)}
          >
            <HealthMark status={status} size={14} /> {status} <strong>{counts.get(status) ?? 0}</strong>
          </button>
        ))}
        {(outOfSync > 0 || wantsOutOfSync) && (
          <button
            type="button"
            class="meter-sync"
            aria-pressed={wantsOutOfSync}
            onClick={() => onChange(withFacet(query, 'sync', wantsOutOfSync ? [] : ['OutOfSync']))}
          >
            <SyncBadge status="OutOfSync" /> <strong>{outOfSync}</strong>
          </button>
        )}
      </fieldset>
    </div>
  );
}

const ROW_HEIGHT = 54;
/** On phones the states stand below the name. */
const PHONE_ROW_HEIGHT = 80;

function ApplicationTable({
  applications,
  chosen,
  favorites,
  onChoose,
}: {
  applications: readonly Application[];
  chosen: ReadonlySet<string>;
  favorites: ReadonlySet<string>;
  onChoose: (chosen: ReadonlySet<string>) => void;
}) {
  const isPhone = usePhone();
  const count = applications.filter((application) => chosen.has(keyOf(application))).length;
  const areAllChosen = count === applications.length;
  const columns: readonly Column<Application>[] = [
    {
      id: 'choice',
      role: 'choice',
      label: (
        <input
          type="checkbox"
          aria-label="Select all shown applications"
          checked={areAllChosen}
          ref={(element) => {
            if (element) element.indeterminate = count > 0 && !areAllChosen;
          }}
          onChange={() => onChoose(areAllChosen ? new Set() : new Set(applications.map(keyOf)))}
        />
      ),
      render: (application) => (
        <ChooseBox
          application={application}
          isChosen={chosen.has(keyOf(application))}
          onChoose={() => onChoose(toggled(chosen, keyOf(application)))}
        />
      ),
    },
    {
      id: 'name',
      role: 'main',
      label: 'Application',
      render: (application) => (
        <NameCell application={application} isFavorite={favorites.has(keyOf(application))} />
      ),
    },
    {
      id: 'health',
      label: 'Health',
      render: (application) => (
        <HealthBadge status={healthOf(application)} title={application.status?.health?.message} />
      ),
    },
    {
      id: 'sync',
      label: 'Sync',
      render: (application) => <SyncBadge status={syncStatusOf(application)} />,
    },
    { id: 'source', role: 'wide', label: 'Source', render: SourceCell },
    { id: 'destination', role: 'wide', label: 'Destination', render: DestinationCell },
    { id: 'operation', role: 'wide', label: 'Last sync', render: OperationCell },
    {
      id: 'actions',
      role: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      render: (application) => <RowMenu application={application} />,
    },
  ];
  return (
    <Table
      label="Applications"
      name="applications"
      columns={columns}
      rows={applications}
      keyOf={keyOf}
      rowHeight={isPhone ? PHONE_ROW_HEIGHT : ROW_HEIGHT}
      isMarked={(application) => chosen.has(keyOf(application))}
    />
  );
}

interface ItemProps {
  application: Application;
  isChosen: boolean;
  isFavorite: boolean;
  onChoose: () => void;
}

const nameOf = ({ metadata }: Application): string => metadata.name ?? '';

function ChooseBox({ application, isChosen, onChoose }: Omit<ItemProps, 'isFavorite'>) {
  return (
    <input
      type="checkbox"
      aria-label={`Select ${nameOf(application)}`}
      checked={isChosen}
      onChange={onChoose}
    />
  );
}

function FavoriteButton({ application, isFavorite }: { application: Application; isFavorite: boolean }) {
  const key = keyOf(application);
  const { favorites } = preferences.value;
  return (
    <IconButton
      label={`Favorite ${nameOf(application)}`}
      icon="star"
      class={isFavorite ? 'favorite is-favorite' : 'favorite'}
      aria-pressed={isFavorite}
      onClick={() =>
        setPreferences({
          favorites: isFavorite ? favorites.filter((item) => item !== key) : [...favorites, key],
        })
      }
    />
  );
}

/** Where an application comes from, short enough for a line. */
function describeSource(application: Application): {
  repository: string;
  address: string;
  place: string;
  more: number;
} {
  const sources = sourcesOf(application.spec);
  const [first] = sources;
  if (!first) return { repository: '', address: '', place: '', more: 0 };
  // The host is the same for most applications, so the end of the address says more.
  const repository = first.repoURL
    .replace(/(?:\.git)?\/*$/, '')
    .split(/[/:]+/)
    .slice(-2)
    .join('/');
  const path = first.chart ?? (locationOf(first) === '/' ? '' : `${locationOf(first)} `);
  return {
    repository,
    address: first.repoURL,
    place: `${path.trimEnd()} @ ${describeRevision(application)}`.trimStart(),
    more: sources.length - 1,
  };
}

function RowMenu({ application }: { application: Application }) {
  const links = externalLinks(application.status?.summary?.externalURLs);
  const items: MenuItem[] = [
    { label: 'Sync…', icon: 'sync', onSelect: () => openApplication(application, { deploy: 'all' }) },
    { label: 'Refresh', icon: 'refresh', onSelect: () => refreshOne(application, 'normal') },
    {
      label: 'Hard refresh',
      icon: 'refresh',
      hint: 'Generates the manifests again',
      onSelect: () => refreshOne(application, 'hard'),
    },
    { label: 'Differences', icon: 'diff', onSelect: () => openApplication(application, { page: 'changes' }) },
    { label: 'History', icon: 'history', onSelect: () => openApplication(application, { page: 'history' }) },
    ...links.slice(0, 5).map(({ title, url }): MenuItem => ({ label: title, icon: 'external', url })),
    {
      label: 'Delete…',
      icon: 'trash',
      isDangerous: true,
      onSelect: () => openApplication(application, { delete: 'true' }),
    },
  ];
  return <Menu label={`Actions for ${nameOf(application)}`} icon="more" look="quiet" items={items} />;
}

const openApplication = (application: Application, parameters: Record<string, string>): void =>
  navigate(applicationLink(application.metadata, parameters));

const refreshOne = (application: Application, kind: 'normal' | 'hard'): void => {
  refresh(application, kind).catch((error: unknown) =>
    notifyError(`${nameOf(application)} was not refreshed`, error),
  );
};

function NameCell({ application, isFavorite }: { application: Application; isFavorite: boolean }) {
  const { metadata, spec } = application;
  return (
    <>
      <span class="cell-main">
        <Link to={applicationLink(metadata)} title={nameOf(application)}>
          {metadata.name}
        </Link>
        <FavoriteButton application={application} isFavorite={isFavorite} />
        {isRefreshing(application) && <Spinner label="Refreshing" />}
      </span>
      <TwoLines more={spec.project} />
    </>
  );
}

/** Text that is cut when it is too long, with a smaller line below it. */
const TwoLines = ({
  main,
  more,
  title,
}: {
  main?: string;
  more?: string | undefined;
  title?: string | undefined;
}) => (
  <>
    {main !== undefined && (
      <span class="cell-main" title={title ?? main}>
        {main}
      </span>
    )}
    <span class="cell-more" title={more}>
      {more}
    </span>
  </>
);

function SourceCell(application: Application) {
  const { repository, address, place, more } = describeSource(application);
  return <TwoLines main={repository} title={address} more={place + (more > 0 ? ` · ${more} more` : '')} />;
}

function DestinationCell({ spec }: Application) {
  const { server, namespace } = spec.destination;
  return <TwoLines main={clusterOf(spec) || '—'} title={server} more={namespace} />;
}

function OperationCell(application: Application) {
  const operation = application.status?.operationState;
  return (
    <>
      <OperationBadge summary={operationOf(application)} />
      <span class="cell-more">
        {operation && <RelativeTime time={operation.finishedAt ?? operation.startedAt} />}
      </span>
    </>
  );
}

function Tile({ application, isChosen, isFavorite, onChoose }: ItemProps) {
  const { metadata, spec, status } = application;
  const { repository, address, place, more } = describeSource(application);
  const operation = status?.operationState;
  const [link] = externalLinks(status?.summary?.externalURLs);
  return (
    <article class={`tile${isChosen ? ' is-chosen' : ''} health-edge-${healthOf(application)}`}>
      <header>
        <ChooseBox application={application} isChosen={isChosen} onChoose={onChoose} />
        <h2>
          <Link to={applicationLink(metadata)} title={nameOf(application)}>
            {metadata.name}
          </Link>
        </h2>
        {isRefreshing(application) && <Spinner label="Refreshing" />}
        <FavoriteButton application={application} isFavorite={isFavorite} />
        <RowMenu application={application} />
      </header>
      <p class="tile-status">
        <HealthBadge status={healthOf(application)} title={status?.health?.message} />
        <SyncBadge status={syncStatusOf(application)} />
      </p>
      <dl>
        <dt>Project</dt>
        <dd title={spec.project}>{spec.project}</dd>
        <dt>Source</dt>
        <dd title={`${address} ${place}`}>
          {repository} {place}
          {more > 0 && ` · ${more} more`}
        </dd>
        <dt>Target</dt>
        <dd title={`${clusterOf(spec)} ${spec.destination.namespace ?? ''}`}>
          {[clusterOf(spec), spec.destination.namespace].filter(Boolean).join(' / ')}
        </dd>
        <dt>Synced</dt>
        <dd>
          {operation ? <RelativeTime time={operation.finishedAt ?? operation.startedAt} /> : 'never'}
          {link && (
            <ExternalLink url={link.url} class="tile-link">
              {link.title}
            </ExternalLink>
          )}
        </dd>
      </dl>
    </article>
  );
}
