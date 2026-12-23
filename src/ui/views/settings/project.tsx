/** One project: what it allows, its roles, sync windows and events. */
import { useState } from 'preact/hooks';
import type {
  ApplicationDestination,
  ApplicationDestinationServiceAccount,
  AppProject,
  AppProjectSpec,
  ClusterResourceRestrictionItem,
  GroupKind,
} from '../../../api/types.ts';
import type { DetailedProjectsResponse } from '../../../rpc/messages.ts';
import { api, linkTo, location, navigate, notify, setParameters } from '../../browser.tsx';
import { useClusters, useRepositories } from '../../data.tsx';
import { useCan, useLoaded, useStore, useTitle } from '../../hooks.tsx';
import { withoutEmptyRows } from '../../lib/documents.ts';
import { externalLinks, safeUrl } from '../../lib/links.ts';
import { path } from '../../lib/request.ts';
import { ExternalLink, Link, Menu, Tabs } from '../../parts/controls.tsx';
import { Await } from '../../parts/feedback.tsx';
import {
  CheckField,
  FieldGroup,
  PairsEditor,
  RowsEditor,
  TextField,
  TextsEditor,
  textColumn,
} from '../../parts/form.tsx';
import { EventsView } from '../events.tsx';
import { ObjectEditor } from '../object-editor.tsx';
import { type Removal, RemovalDialog } from './parts.tsx';
import { projectLink } from './projects.tsx';
import { RolesTab } from './roles.tsx';
import { WindowsTab } from './windows.tsx';

/** What the tabs need to show and change a project. */
export interface ProjectProps {
  readonly project: AppProject;
  readonly canEdit: boolean;
  /** Changes the newest version of the project and shows the result. */
  readonly update: (change: (spec: AppProjectSpec) => AppProjectSpec) => Promise<void>;
}

const urlOf = (name: string): string => path`/v1/projects/${name}`;

const saveProject = (project: AppProject): Promise<AppProject> =>
  api.put<AppProject>(urlOf(project.metadata.name ?? ''), {
    project: { ...project, spec: withoutEmptyRows(project.spec) },
  });

export function ProjectView({ name }: { name: string }) {
  useTitle(name);
  const { search } = useStore(location);
  const loaded = useLoaded(
    (signal) => api.get<DetailedProjectsResponse>(`${urlOf(name)}/detailed`, { signal }),
    [],
  );
  const canEdit = useCan('projects', 'update', name) ?? true;
  const canDelete = useCan('projects', 'delete', name) ?? true;
  const [removal, setRemoval] = useState<Removal>();
  const { project, globalProjects = [] } = loaded.data ?? {};
  const show = (saved: AppProject): void => loaded.set({ ...loaded.data, project: saved });
  const update: ProjectProps['update'] = async (change) => {
    const latest = await api.get<AppProject>(urlOf(name));
    show(await saveProject({ ...latest, spec: change(latest.spec) }));
  };
  const tab = search.get('tab') ?? 'summary';
  const tabs = [
    { id: 'summary', label: 'What it allows' },
    { id: 'roles', label: 'Roles', badge: project?.spec.roles?.length },
    { id: 'windows', label: 'Sync windows', badge: project?.spec.syncWindows?.length },
    { id: 'events', label: 'Events' },
  ];
  return (
    <>
      <nav class="breadcrumbs" aria-label="Where you are">
        <Link to="settings">Settings</Link>
        <span aria-hidden="true">/</span>
        <Link to="settings/projects">Projects</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{name}</span>
      </nav>
      <header class="view-header">
        <div>
          <h1 tabIndex={-1}>{name}</h1>
          <p class="muted">{project?.spec.description}</p>
          <ProjectLinks name={name} />
        </div>
        <div class="view-actions">
          <Link class="button button-normal" to={linkTo({ view: 'applications' }, { proj: name })}>
            Applications
          </Link>
          <Menu
            label="More actions"
            icon="more"
            items={[
              {
                label: 'Delete…',
                icon: 'trash',
                isDangerous: true,
                isDisabled: !canDelete,
                onSelect: () =>
                  setRemoval({
                    title: `Delete the project ${name}`,
                    action: 'Delete the project',
                    text: 'This only works when no application belongs to it. Its roles and their tokens stop working.',
                    typed: name,
                    remove: async () => {
                      await api.delete(urlOf(name));
                      notify(`Deleted ${name}`);
                      navigate('settings/projects');
                    },
                  }),
              },
            ]}
          />
        </div>
      </header>
      <Tabs
        label={`Parts of ${name}`}
        current={tab}
        tabs={tabs.map((item) => ({
          ...item,
          to: projectLink(name, item.id === 'summary' ? {} : { tab: item.id }),
        }))}
      />
      <div class="application-content">
        <Await loaded={loaded} what="the project">
          {() => {
            if (!project) return null;
            const props = { project, canEdit, update };
            if (tab === 'roles') return <RolesTab {...props} />;
            if (tab === 'windows') return <WindowsTab {...props} />;
            if (tab === 'events')
              return (
                <EventsView
                  url={`${urlOf(name)}/events`}
                  query={{}}
                  version={project.metadata.resourceVersion ?? ''}
                />
              );
            return (
              <ObjectEditor
                kind="AppProject"
                object={project}
                canEdit={canEdit}
                tidy={withoutEmptyRows}
                load={() => api.get<AppProject>(urlOf(name))}
                save={saveProject}
                onSaved={show}
                note={<Inherited projects={globalProjects} />}
                form={(current, onChange) => <Form project={current} onChange={onChange} />}
              />
            );
          }}
        </Await>
      </div>
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </>
  );
}

function ProjectLinks({ name }: { name: string }) {
  const { data } = useLoaded(
    (signal) => api.get<{ items?: { url?: string; title?: string }[] }>(`${urlOf(name)}/links`, { signal }),
    [],
  );
  const links = externalLinks(
    (data?.items ?? []).map(({ url, title }) => (title ? `${title}|${url}` : `${url}`)),
  );
  if (links.length === 0) return null;
  return (
    <p class="inline">
      {links.map(({ url, title }) => (
        <ExternalLink key={url} url={safeUrl(url) ?? ''}>
          {title}
        </ExternalLink>
      ))}
    </p>
  );
}

const Inherited = ({ projects }: { projects: readonly AppProject[] }) =>
  projects.length === 0 ? null : (
    <p>
      It also has the rules of the global{' '}
      {projects.map(({ metadata: { name = '' } }, index) => (
        <span key={name}>
          {index > 0 && ', '}
          <Link to={projectLink(name)}>{name}</Link>
        </span>
      ))}
      .
    </p>
  );

type KindRow = GroupKind & { name?: string };

const withoutEmptyName = ({ name, ...row }: KindRow): KindRow => (name ? { ...row, name } : row);

/** Kinds of resources with their group. */
const KindsEditor = ({
  title,
  hint,
  rows = [],
  hasNames = false,
  onChange,
}: {
  title: string;
  hint: string;
  rows: readonly KindRow[] | undefined;
  hasNames?: boolean;
  onChange: (rows: ClusterResourceRestrictionItem[]) => void;
}) => (
  <RowsEditor<KindRow>
    title={title}
    hint={hint}
    itemName="kind"
    rows={rows}
    empty={{ group: '*', kind: '*' }}
    onChange={(next) => onChange(next.map(withoutEmptyName))}
    columns={[
      textColumn('group', 'API group', { placeholder: 'core group' }),
      textColumn('kind', 'Kind'),
      ...(hasNames ? [textColumn<'name', KindRow>('name', 'Name', { placeholder: 'any name' })] : []),
    ]}
  />
);

function Form({ project, onChange }: { project: AppProject; onChange: (project: AppProject) => void }) {
  const { metadata, spec } = project;
  const set = (changes: Partial<AppProjectSpec>): void =>
    onChange({ ...project, spec: { ...spec, ...changes } });
  const repositories = useRepositories().map(({ repo }) => repo);
  const clusters = useClusters();
  const { orphanedResources } = spec;
  return (
    <>
      <section class="card stack" aria-label="General">
        <TextField
          label="Description"
          value={spec.description ?? ''}
          onChange={(description) => set({ description })}
        />
        <PairsEditor
          title="Labels"
          itemName="label"
          value={metadata.labels}
          onChange={(labels) => onChange({ ...project, metadata: { ...metadata, labels } })}
        />
      </section>
      <section class="card stack" aria-label="Sources and destinations">
        <TextsEditor
          title="Repositories"
          hint="Where applications may come from. * is any text, ! in front forbids"
          itemName="repository"
          value={spec.sourceRepos}
          suggestions={['*', ...repositories]}
          onChange={(sourceRepos) => set({ sourceRepos })}
        />
        <RowsEditor<ApplicationDestination>
          title="Destinations"
          hint="Where applications may deploy to. Name a cluster by its address or by its name"
          itemName="destination"
          rows={spec.destinations ?? []}
          empty={{ server: '*', namespace: '*', name: '*' }}
          onChange={(destinations) => set({ destinations: [...destinations] })}
          columns={[
            textColumn('server', 'Address', { list: 'project-server' }),
            textColumn('name', 'Name', { list: 'project-name' }),
            textColumn('namespace', 'Namespace'),
          ]}
        />
        <datalist id="project-server">
          {clusters.map(({ server }) => (
            <option key={server} value={server} />
          ))}
        </datalist>
        <datalist id="project-name">
          {clusters.map(({ name }) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <CheckField
          label="Only clusters of this project"
          hint="Destinations have to be clusters that were added for this project"
          checked={spec.permitOnlyProjectScopedClusters ?? false}
          onChange={(permitOnlyProjectScopedClusters) => set({ permitOnlyProjectScopedClusters })}
        />
        <TextsEditor
          title="Namespaces of applications"
          hint="Where Application resources of this project may live, besides the namespace of Argo CD"
          itemName="namespace"
          value={spec.sourceNamespaces}
          onChange={(sourceNamespaces) => set({ sourceNamespaces })}
        />
      </section>
      <section class="card stack" aria-label="Kinds of resources">
        <KindsEditor
          title="Allowed cluster resources"
          hint="Without an entry no resource outside of a namespace is allowed"
          hasNames
          rows={spec.clusterResourceWhitelist}
          onChange={(clusterResourceWhitelist) => set({ clusterResourceWhitelist })}
        />
        <KindsEditor
          title="Forbidden cluster resources"
          hint="Wins over what is allowed"
          hasNames
          rows={spec.clusterResourceBlacklist}
          onChange={(clusterResourceBlacklist) => set({ clusterResourceBlacklist })}
        />
        <KindsEditor
          title="Allowed resources in namespaces"
          hint="Without an entry all kinds are allowed"
          rows={spec.namespaceResourceWhitelist}
          onChange={(namespaceResourceWhitelist) => set({ namespaceResourceWhitelist })}
        />
        <KindsEditor
          title="Forbidden resources in namespaces"
          hint="Wins over what is allowed"
          rows={spec.namespaceResourceBlacklist}
          onChange={(namespaceResourceBlacklist) => set({ namespaceResourceBlacklist })}
        />
      </section>
      <section class="card stack" aria-label="Trust">
        <RowsEditor<ApplicationDestinationServiceAccount>
          title="Service accounts for syncs"
          hint="With impersonation a sync uses the first account whose destination fits"
          itemName="service account"
          rows={spec.destinationServiceAccounts ?? []}
          empty={{ server: '*', namespace: '*', defaultServiceAccount: '' }}
          onChange={(rows) => set({ destinationServiceAccounts: [...rows] })}
          columns={[
            textColumn('server', 'Address'),
            textColumn('namespace', 'Namespace'),
            textColumn('defaultServiceAccount', 'Service account'),
          ]}
        />
        <TextsEditor
          title="GnuPG keys"
          hint="When there are any, only commits that are signed with one of them are deployed"
          itemName="key"
          label="Key ID"
          value={spec.signatureKeys?.map(({ keyID }) => keyID)}
          onChange={(keys) => set({ signatureKeys: keys.map((keyID) => ({ keyID })) })}
        />
      </section>
      <section class="card stack" aria-label="Orphaned resources">
        <FieldGroup title="Orphaned resources">
          <CheckField
            label="Look for resources that no application manages"
            hint="In the namespaces of the destinations"
            checked={orphanedResources !== undefined}
            onChange={(isOn) => {
              const { orphanedResources: _, ...rest } = spec;
              onChange({ ...project, spec: isOn ? { ...rest, orphanedResources: { warn: true } } : rest });
            }}
          />
          {orphanedResources && (
            <CheckField
              label="Warn on the applications"
              checked={orphanedResources.warn ?? true}
              onChange={(warn) => set({ orphanedResources: { ...orphanedResources, warn } })}
            />
          )}
        </FieldGroup>
        {orphanedResources && (
          <KindsEditor
            title="Resources to leave out"
            hint="Patterns such as * are allowed"
            hasNames
            rows={orphanedResources.ignore?.map(({ group = '', kind = '', name = '' }) => ({
              group,
              kind,
              name,
            }))}
            onChange={(ignore) => set({ orphanedResources: { ...orphanedResources, ignore } })}
          />
        )}
      </section>
    </>
  );
}

/** Opens a part of a project with the address, so that it can be linked. */
export const openTabItem = (name: string, value: string | undefined): void =>
  setParameters({ [name]: value });
