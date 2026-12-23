/** The list of projects. */
import { useState } from 'preact/hooks';
import type { AppProject, AppProjectList } from '../../../api/types.ts';
import { api, linkTo, location, navigate, notify, setParameters } from '../../browser.tsx';
import { useLoaded, useStore, useTitle } from '../../hooks.tsx';
import { Button, Link } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { TextField } from '../../parts/form.tsx';
import type { Column } from '../../parts/table.tsx';
import { closeParameter, FormDialog, SearchableList, SectionHeader } from './parts.tsx';

export const projectLink = (name: string, parameters = {}): string =>
  linkTo({ view: 'settings', section: 'projects', item: name }, parameters);

const countOf = (values: readonly unknown[] | undefined): string => String(values?.length ?? 0);

const COLUMNS: readonly Column<AppProject>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: ({ metadata: { name = '' }, spec }) => (
      <>
        <Link to={projectLink(name)} class="cell-main">
          {name}
        </Link>
        <span class="cell-more">{spec.description}</span>
      </>
    ),
  },
  { id: 'count', label: 'Repositories', render: ({ spec }) => patternsOf(spec.sourceRepos) },
  {
    id: 'destinations',
    label: 'Destinations',
    render: ({ spec }) =>
      patternsOf(spec.destinations?.map(({ name, server, namespace }) => `${name || server}/${namespace}`)),
  },
  { id: 'short', label: 'Roles', role: 'wide', render: ({ spec }) => countOf(spec.roles) },
  { id: 'windows', label: 'Sync windows', role: 'wide', render: ({ spec }) => countOf(spec.syncWindows) },
];

const patternsOf = (patterns: readonly string[] | undefined): string => {
  if (!patterns || patterns.length === 0) return 'none';
  const [first = ''] = patterns;
  if (/^\*(\/\*)?$/.test(first)) return 'all';
  return patterns.length === 1 ? first : `${patterns.length} patterns`;
};

export function ProjectsSection() {
  useTitle('Projects');
  const { search } = useStore(location);
  const loaded = useLoaded(async (signal): Promise<readonly AppProject[]> => {
    const { items } = await api.get<AppProjectList>('/v1/projects', { signal });
    return items ?? [];
  }, []);
  const create = (
    <Button look="primary" icon="add" onClick={() => setParameters({ add: 'true' })}>
      New project
    </Button>
  );
  return (
    <>
      <SectionHeader title="Projects">{create}</SectionHeader>
      <SearchableList
        loaded={loaded}
        what="projects"
        name="projects"
        columns={COLUMNS}
        keyOf={({ metadata }) => metadata.name ?? ''}
        textOf={({ metadata, spec }) => `${metadata.name} ${spec.description ?? ''}`}
        empty={
          <Empty icon="project" title="No projects" actions={create}>
            There are none that you may see.
          </Empty>
        }
      />
      {search.get('add') !== null && <NewProjectDialog onClose={closeParameter('add')} />}
    </>
  );
}

function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  return (
    <FormDialog
      title="New project"
      action="Create"
      size="small"
      problem={name.trim() === '' ? 'The project needs a name' : undefined}
      staysOpen
      onClose={onClose}
      onSubmit={async () => {
        const project = { metadata: { name: name.trim() }, spec: description ? { description } : {} };
        const created = await api.post<AppProject>('/v1/projects', { project });
        notify(`Created ${created.metadata.name}`);
        navigate(projectLink(created.metadata.name ?? ''));
      }}
    >
      <TextField label="Name" value={name} data-autofocus onChange={setName} />
      <TextField label="Description" value={description} onChange={setDescription} />
      <p class="field-hint">
        It allows nothing at first. You choose repositories and destinations on the next page.
      </p>
    </FormDialog>
  );
}
