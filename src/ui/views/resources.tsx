/** All resources of all applications. */
import { useMemo } from 'preact/hooks';
import type { ApplicationList, ResourceStatus } from '../../api/types.ts';
import { api, applicationLink, location, setParameters } from '../browser.tsx';
import { useDelayed, useLoaded, usePhone, useStore, useTitle } from '../hooks.tsx';
import { HEALTH_STATUSES, SYNC_STATUSES } from '../lib/application.ts';
import { Button, Link, Menu } from '../parts/controls.tsx';
import { Await, Empty } from '../parts/feedback.tsx';
import { SearchField } from '../parts/form.tsx';
import { HealthBadge, SyncBadge } from '../parts/status.tsx';
import { type Column, Table } from '../parts/table.tsx';

interface Row {
  readonly key: string;
  readonly application: { name: string; namespace?: string };
  readonly project: string;
  readonly cluster: string;
  readonly resource: ResourceStatus;
  /** What the search looks at. */
  readonly text: string;
}

const FIELDS = [
  'metadata.name',
  'metadata.namespace',
  'spec.project',
  'spec.destination',
  'status.resources',
];
const ROW_HEIGHT = 54;
const PHONE_ROW_HEIGHT = 100;

async function loadRows(signal: AbortSignal): Promise<Row[]> {
  const { items } = await api.get<ApplicationList>('/v1/applications', {
    query: { fields: FIELDS.map((field) => `items.${field}`).join(',') },
    signal,
  });
  return (items ?? []).flatMap(({ metadata: { name = '', namespace }, spec, status }) =>
    (status?.resources ?? []).map((resource): Row => {
      const { group = '', kind = '', namespace: place = '', name: resourceName = '' } = resource;
      const cluster = spec.destination.name || spec.destination.server || '';
      return {
        key: [namespace, name, group, kind, place, resourceName].join('/'),
        application: { name, ...(namespace ? { namespace } : {}) },
        project: spec.project,
        cluster,
        resource,
        text: [kind, resourceName, place, name, spec.project, cluster].join(' ').toLowerCase(),
      };
    }),
  );
}

const COLUMNS: readonly Column<Row>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: ({ application, resource: { group = '', kind = '', namespace = '', name = '' } }) => (
      <>
        <Link
          class="cell-main"
          to={applicationLink(application, { node: [group, kind, namespace, name, '0'].join('/') })}
        >
          {name}
        </Link>
        <span class="cell-more">
          {kind}
          {namespace && ` in ${namespace}`}
        </span>
      </>
    ),
  },
  {
    id: 'health',
    label: 'Health',
    render: ({ resource }) => resource.health?.status && <HealthBadge status={resource.health.status} />,
  },
  {
    id: 'sync',
    label: 'Sync',
    render: ({ resource }) => resource.status && <SyncBadge status={resource.status} />,
  },
  {
    id: 'application',
    label: 'Application',
    render: ({ application, project }) => (
      <>
        <Link class="cell-main" to={applicationLink(application)}>
          {application.name}
        </Link>
        <span class="cell-more">{project}</span>
      </>
    ),
  },
  { id: 'cluster', label: 'Cluster', role: 'wide', render: ({ cluster }) => cluster },
];

const listOf = (search: URLSearchParams, name: string): readonly string[] =>
  (search.get(name) ?? '').split(',').filter(Boolean);

export function ResourcesView() {
  useTitle('Resources');
  const { search } = useStore(location);
  const loaded = useLoaded(loadRows, []);
  const isPhone = usePhone();
  const text = search.get('search') ?? '';
  const words = useDelayed(text, 120);
  const rows = loaded.data;
  const kinds = useMemo(
    () => [...new Set((rows ?? []).map(({ resource }) => resource.kind ?? ''))].sort(),
    [rows],
  );
  // Controllers can be told to keep the health of resources out of the applications, which is the default.
  const hasHealth = useMemo(() => rows?.some(({ resource }) => resource.health?.status) ?? false, [rows]);
  const shown = useMemo(() => {
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    const kind = listOf(search, 'kind');
    const health = listOf(search, 'health');
    const sync = listOf(search, 'sync');
    const has = (list: readonly string[], value = ''): boolean => list.length === 0 || list.includes(value);
    return (rows ?? []).filter(
      ({ resource, text: content }) =>
        has(kind, resource.kind) &&
        has(health, resource.health?.status) &&
        has(sync, resource.status) &&
        wanted.every((word) => content.includes(word)),
    );
  }, [rows, words, search]);
  const menu = (name: string, label: string, values: readonly string[]) => {
    const chosen = listOf(search, name);
    return (
      <Menu
        label={label}
        text={chosen.length > 0 ? `${label}: ${chosen.join(', ')}` : label}
        items={values.map((value) => ({
          label: value,
          isChecked: chosen.includes(value),
          onSelect: () => {
            const next = chosen.includes(value)
              ? chosen.filter((item) => item !== value)
              : [...chosen, value];
            setParameters({ [name]: next.join(',') || undefined });
          },
        }))}
      />
    );
  };
  return (
    <>
      <header class="view-header">
        <h1 tabIndex={-1}>Resources</h1>
        <div class="view-actions">
          <Button icon="refresh" isBusy={loaded.isLoading && rows !== undefined} onClick={loaded.reload}>
            Reload
          </Button>
        </div>
      </header>
      <Await loaded={loaded} what="the resources">
        {(all) => (
          <>
            <div class="toolbar toolbar-wrapping">
              <SearchField
                label="Search resources"
                placeholder="Kind, name, namespace, application…"
                value={text}
                onChange={(value) => setParameters({ search: value || undefined }, { replace: true })}
              />
              {menu('kind', 'Kind', kinds)}
              {hasHealth && menu('health', 'Health', HEALTH_STATUSES)}
              {menu('sync', 'Sync', SYNC_STATUSES)}
            </div>
            <p class="muted result-count" role="status">
              {shown.length === all.length ? all.length : `${shown.length} of ${all.length}`} resources
            </p>
            {shown.length === 0 ? (
              <Empty icon="search" title={all.length === 0 ? 'No resources' : 'No resource fits'} />
            ) : (
              <Table
                label="Resources"
                name="all-resources"
                columns={hasHealth ? COLUMNS : COLUMNS.filter(({ id }) => id !== 'health')}
                rows={shown}
                keyOf={({ key }) => key}
                rowHeight={isPhone ? PHONE_ROW_HEIGHT : ROW_HEIGHT}
              />
            )}
          </>
        )}
      </Await>
    </>
  );
}
