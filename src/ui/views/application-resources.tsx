/** The resources of an application as a tree or as a list, with a panel for the one that is open. */
import { useMemo, useState } from 'preact/hooks';
import type { Application, ApplicationTree } from '../../api/types.ts';
import { compareStrings } from '../../json/index.ts';
import { location, preferences, setParameters, setPreferences } from '../browser.tsx';
import { usePhone, useStore } from '../hooks.tsx';
import { HEALTH_STATUSES, SYNC_STATUSES } from '../lib/application.ts';
import {
  buildResources,
  filterResources,
  flatten,
  isFiltered,
  parseResourceFilter,
  type Resource,
  type ResourceFilter,
  writeResourceFilter,
} from '../lib/resource-tree.ts';
import { Button, Choice, Menu, type MenuItem } from '../parts/controls.tsx';
import { Empty, LoadError, Loading } from '../parts/feedback.tsx';
import { SearchField } from '../parts/form.tsx';
import { ResourceGraph } from './resource-graph.tsx';
import { ResourceList } from './resource-list.tsx';
import { ResourcePanel } from './resource-panel.tsx';

/** The resource that an address opens: `group/kind/namespace/name/container`. */
function splitNode(node: string | null): { key: string | undefined; container: number } {
  if (!node) return { key: undefined, container: 0 };
  const parts = node.split('/');
  return { key: parts.slice(0, 4).join('/'), container: Number(parts[4]) || 0 };
}

const openResource = (key: string | undefined): void =>
  setParameters({ node: key === undefined ? undefined : `${key}/0`, tab: undefined, container: undefined });

export function ResourcesTab({
  application,
  tree,
  treeError,
}: {
  application: Application;
  tree: ApplicationTree | undefined;
  treeError: unknown;
}) {
  const { search } = useStore(location);
  const resourceView = useStore(preferences, (value) => value.resourceView);
  const isPhone = usePhone();
  const resourceText = search.get('resource');
  const filter = useMemo(() => parseResourceFilter(resourceText), [resourceText]);
  const hasOrphans = search.get('orphaned') === 'true';
  const view = { tree: 'tree', list: 'list', network: 'tree', pods: 'list' } as const;
  const wantedView = search.get('view') ?? '';
  const usualView = resourceView === 'auto' ? (isPhone ? 'list' : 'tree') : resourceView;
  const shownView = Object.hasOwn(view, wantedView) ? view[wantedView as keyof typeof view] : usualView;
  const statuses = application.status?.resources;
  const roots = useMemo(() => buildResources(tree, statuses, { hasOrphans }), [tree, statuses, hasOrphans]);
  const shown = useMemo(() => filterResources(roots, filter), [roots, filter]);
  const all = useMemo(() => flatten(roots), [roots]);
  const { key, container } = splitNode(search.get('node'));
  const selected = key === undefined ? undefined : all.find((resource) => resource.key === key);
  const setFilter = (next: ResourceFilter): void =>
    setParameters({ resource: writeResourceFilter(next) }, { replace: true });
  const orphans = tree?.orphanedNodes?.length ?? 0;
  if (treeError !== undefined && !tree && all.length === 0)
    return <LoadError error={treeError} title="Cannot load the resources" />;
  return (
    <div class={`resources${selected ? ' has-panel' : ''}`}>
      <section class="resources-main" aria-label="Resources">
        <div class="toolbar">
          <FilterTools resources={all} filter={filter} onChange={setFilter} />
          {orphans > 0 && (
            <Button
              aria-pressed={hasOrphans}
              onClick={() => setParameters({ orphaned: hasOrphans ? undefined : 'true' }, { replace: true })}
            >
              {hasOrphans ? 'Hide' : 'Show'} {orphans} orphaned
            </Button>
          )}
          <Choice
            label="View of the resources"
            value={shownView}
            options={[
              { value: 'tree', label: 'Tree', icon: 'tree' },
              { value: 'list', label: 'List', icon: 'list' },
            ]}
            onChange={(value) => {
              setPreferences({ resourceView: value });
              setParameters({ view: undefined }, { replace: true });
            }}
          />
        </div>
        {all.length === 0 && !tree && <Loading label="Loading the resources" />}
        {all.length === 0 && tree && (
          <Empty icon="resources" title="No resources">
            The source of this application contains no manifests, or they cannot be generated.
          </Empty>
        )}
        {all.length > 0 && shown.length === 0 && (
          <Empty
            icon="filter"
            title="No resource fits"
            actions={
              <Button onClick={() => setParameters({ resource: undefined }, { replace: true })}>
                Clear the filter
              </Button>
            }
          />
        )}
        {shown.length > 0 &&
          (shownView === 'tree' ? (
            <ResourceGraph
              application={application}
              roots={shown}
              isComplete={tree !== undefined}
              isFiltered={isFiltered(filter)}
              selected={key}
              onSelect={openResource}
            />
          ) : (
            <ResourceList roots={shown} filter={filter} selected={key} onSelect={openResource} />
          ))}
      </section>
      {selected && (
        <ResourcePanel
          key={selected.key}
          application={application}
          resource={selected}
          container={container}
          onClose={() => openResource(undefined)}
        />
      )}
    </div>
  );
}

function FilterTools({
  resources,
  filter,
  onChange,
}: {
  resources: readonly Resource[];
  filter: ResourceFilter;
  onChange: (filter: ResourceFilter) => void;
}) {
  const [text, setText] = useState(filter.search);
  const kinds = [...new Set([...resources.map(({ kind }) => kind), ...filter.kinds])].sort(compareStrings);
  const toggled = (values: readonly string[], value: string): string[] =>
    values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
  const itemsFor = (
    values: readonly string[],
    chosen: readonly string[],
    set: (values: string[]) => void,
  ): MenuItem[] => [
    { label: 'All', isChecked: chosen.length === 0, onSelect: () => set([]) },
    ...values.map((value) => ({
      label: value,
      isChecked: chosen.includes(value),
      onSelect: () => set(toggled(chosen, value)),
    })),
  ];
  const menu = (label: string, values: readonly string[], field: 'kinds' | 'health' | 'sync') => (
    <Menu
      label={label}
      text={filter[field].length > 0 ? `${label}: ${filter[field].join(', ')}` : label}
      items={itemsFor(values, filter[field], (chosen) => onChange({ ...filter, [field]: chosen }))}
    />
  );
  return (
    <>
      <SearchField
        label="Search resources"
        placeholder="Kind or name…"
        value={text}
        onChange={(next) => {
          setText(next);
          onChange({ ...filter, search: next.trim() });
        }}
      />
      {menu('Kind', kinds, 'kinds')}
      {menu('Health', HEALTH_STATUSES, 'health')}
      {menu('Sync', SYNC_STATUSES, 'sync')}
    </>
  );
}
