/** The filters of the list of applications. */
import { useId, useState } from 'preact/hooks';
import { compareStrings } from '../../json/index.ts';
import { HEALTH_STATUSES, SYNC_STATUSES } from '../lib/application.ts';
import {
  type ApplicationQuery,
  countFilters,
  type Facet,
  type Selection,
  withFacet,
} from '../lib/application-filter.ts';
import { Button, IconButton } from '../parts/controls.tsx';
import { CheckField } from '../parts/form.tsx';
import { HealthBadge, SyncBadge } from '../parts/status.tsx';

/** Longer lists are cut until somebody asks for the rest. */
const SHORT = 6;

interface FacetGroup {
  readonly facet: Facet;
  readonly title: string;
  /** Values that are offered even when no application has them. */
  readonly fixed?: readonly string[];
  /** What to type into the field below the choices. Without it there is no field. */
  readonly placeholder?: string;
}

const GROUPS: readonly FacetGroup[] = [
  { facet: 'sync', title: 'Sync status', fixed: SYNC_STATUSES },
  { facet: 'health', title: 'Health', fixed: HEALTH_STATUSES },
  { facet: 'operation', title: 'Last operation' },
  { facet: 'autoSync', title: 'Automated sync', fixed: ['Enabled', 'Disabled'] },
  { facet: 'project', title: 'Project', placeholder: 'team-*' },
  { facet: 'label', title: 'Labels', placeholder: 'tier in (web, api)' },
  { facet: 'cluster', title: 'Cluster', placeholder: 'prod-*' },
  { facet: 'namespace', title: 'Namespace', placeholder: 'shop-*' },
  { facet: 'repository', title: 'Repository', placeholder: 'https://example.com/*' },
  { facet: 'revision', title: 'Target revision', placeholder: 'release-*' },
  { facet: 'annotation', title: 'Annotations', placeholder: 'owner=platform' },
];

export function FilterPanel({
  query,
  counts,
  onChange,
}: {
  query: ApplicationQuery;
  counts: Selection['counts'];
  onChange: (query: ApplicationQuery) => void;
}) {
  return (
    <div class="filter-panel">
      <div class="filter-top">
        <CheckField
          label="Only favorites"
          checked={query.onlyFavorites}
          onChange={(onlyFavorites) => onChange({ ...query, onlyFavorites })}
        />
        {countFilters(query) > 0 && (
          <Button look="quiet" onClick={() => onChange({ ...query, wanted: {}, onlyFavorites: false })}>
            Clear
          </Button>
        )}
      </div>
      {GROUPS.map((group) => (
        <FacetFilter
          key={group.facet}
          group={group}
          wanted={query.wanted[group.facet] ?? []}
          counts={counts[group.facet]}
          onChange={(values) => onChange(withFacet(query, group.facet, values))}
        />
      ))}
    </div>
  );
}

function FacetFilter({
  group,
  wanted,
  counts,
  onChange,
}: {
  group: FacetGroup;
  wanted: readonly string[];
  counts: ReadonlyMap<string, number>;
  onChange: (values: readonly string[]) => void;
}) {
  const { facet, title, fixed, placeholder } = group;
  const [isLong, setLong] = useState(false);
  // Groups that most people do not need are closed until they are used.
  const [isOpen, setOpen] = useState(
    wanted.length > 0 || ['sync', 'health', 'project', 'label', 'cluster'].includes(facet),
  );
  const others = [...new Set([...wanted, ...counts.keys()])].filter((value) => !fixed?.includes(value));
  others.sort(
    (a, b) =>
      Number(wanted.includes(b)) - Number(wanted.includes(a)) ||
      (counts.get(b) ?? 0) - (counts.get(a) ?? 0) ||
      compareStrings(a, b),
  );
  const values = [...(fixed ?? []), ...others];
  const shown = isLong ? values.slice(0, 200) : values.slice(0, Math.max(SHORT, wanted.length));
  const toggle = (value: string): void =>
    onChange(wanted.includes(value) ? wanted.filter((item) => item !== value) : [...wanted, value]);
  return (
    <details class="facet" open={isOpen} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {title}
        {wanted.length > 0 && <span class="count">{wanted.length}</span>}
      </summary>
      {isOpen && (
        <fieldset>
          <legend class="hidden">{title}</legend>
          {shown.map((value) => (
            <label key={value} class="facet-value" title={value}>
              <input type="checkbox" checked={wanted.includes(value)} onChange={() => toggle(value)} />
              <span class="facet-name">
                {facet === 'health' ? (
                  <HealthBadge status={value} />
                ) : facet === 'sync' ? (
                  <SyncBadge status={value} />
                ) : (
                  value
                )}
              </span>
              {facet !== 'annotation' && !value.includes('*') && (
                <span class="facet-count">{counts.get(value) ?? 0}</span>
              )}
            </label>
          ))}
          {values.length > shown.length && !isLong && (
            <Button look="quiet" onClick={() => setLong(true)}>
              Show {values.length - shown.length} more
            </Button>
          )}
          {placeholder && (
            <PatternField
              title={title}
              placeholder={placeholder}
              onAdd={(value) => !wanted.includes(value) && onChange([...wanted, value])}
            />
          )}
        </fieldset>
      )}
    </details>
  );
}

function PatternField({
  title,
  placeholder,
  onAdd,
}: {
  title: string;
  placeholder: string;
  onAdd: (value: string) => void;
}) {
  const [text, setText] = useState('');
  const id = useId();
  const add = (): void => {
    if (text.trim() === '') return;
    onAdd(text.trim());
    setText('');
  };
  return (
    <div class="pattern-field">
      <label class="hidden" for={id}>
        Filter {title.toLowerCase()} by a pattern
      </label>
      <input
        id={id}
        type="text"
        spellcheck={false}
        placeholder={placeholder}
        value={text}
        onInput={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            add();
          }
        }}
      />
      <IconButton label={`Add this pattern for ${title.toLowerCase()}`} icon="add" onClick={add} />
    </div>
  );
}
