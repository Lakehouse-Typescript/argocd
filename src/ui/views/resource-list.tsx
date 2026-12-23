/** The resources of an application as a table. */
import { useMemo } from 'preact/hooks';
import { usePhone } from '../hooks.tsx';
import { fitsFilter, flatten, type Resource, type ResourceFilter } from '../lib/resource-tree.ts';
import { RelativeTime } from '../parts/controls.tsx';
import { HealthBadge, SyncBadge } from '../parts/status.tsx';
import { type Column, Table } from '../parts/table.tsx';

const ROW_HEIGHT = 46;
const PHONE_ROW_HEIGHT = 86;

export function ResourceList({
  roots,
  filter,
  selected,
  onSelect,
}: {
  roots: readonly Resource[];
  filter: ResourceFilter;
  selected: string | undefined;
  onSelect: (key: string) => void;
}) {
  const isPhone = usePhone();
  // The parents of what fits are only there to hold the tree together.
  const rows = useMemo(
    () => flatten(roots).filter((resource) => fitsFilter(resource, filter)),
    [roots, filter],
  );
  const columns: readonly Column<Resource>[] = [
    {
      id: 'name',
      role: 'main',
      label: 'Name',
      render: ({ key, name, kind, namespace }) => (
        <>
          <button type="button" class="link-button cell-main" title={name} onClick={() => onSelect(key)}>
            {name}
          </button>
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
      render: ({ health }) => health?.status && <HealthBadge status={health.status} title={health.message} />,
    },
    { id: 'sync', label: 'Sync', render: ({ sync }) => sync && <SyncBadge status={sync} /> },
    { id: 'wave', role: 'wide', label: 'Sync wave', render: ({ status }) => status?.syncWave },
    {
      id: 'created',
      role: 'wide',
      label: 'Created',
      render: ({ createdAt }) => createdAt && <RelativeTime time={createdAt} />,
    },
  ];
  return (
    <Table
      label="Resources"
      name="resources"
      columns={columns}
      rows={rows}
      keyOf={({ key }) => key}
      rowHeight={isPhone ? PHONE_ROW_HEIGHT : ROW_HEIGHT}
      isMarked={({ key }) => key === selected}
    />
  );
}
