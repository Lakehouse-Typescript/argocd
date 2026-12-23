/** The clusters that applications are deployed to. */
import { Fragment } from 'preact';
import { useState } from 'preact/hooks';
import type { Cluster, ClusterList } from '../../../api/types.ts';
import { api, linkTo, navigate, notify } from '../../browser.tsx';
import { useProjectNames } from '../../data.tsx';
import { useAction, useCan, useLoaded, useTitle } from '../../hooks.tsx';
import { path } from '../../lib/request.ts';
import { Button, Link, Menu, RelativeTime } from '../../parts/controls.tsx';
import { Await, Empty, Notice } from '../../parts/feedback.tsx';
import { PairsEditor, TextField, TextsEditor } from '../../parts/form.tsx';
import type { Column } from '../../parts/table.tsx';
import { FormDialog, type Removal, RemovalDialog, SearchableList, SectionHeader } from './parts.tsx';
import { ConnectionBadge } from './repositories.tsx';

const clusterLink = (server: string): string =>
  linkTo({ view: 'settings', section: 'clusters', item: server });
const connectionOf = ({ info, connectionState }: Cluster) => info?.connectionState ?? connectionState;

const COLUMNS: readonly Column<Cluster>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: ({ name, server }) => (
      <>
        <Link to={clusterLink(server)} class="cell-main">
          {name || server}
        </Link>
        <span class="cell-more">{server}</span>
      </>
    ),
  },
  {
    id: 'state',
    label: 'Connection',
    render: (cluster) => <ConnectionBadge state={connectionOf(cluster)} />,
  },
  {
    id: 'short',
    label: 'Version',
    render: ({ info, serverVersion }) => info?.serverVersion || serverVersion,
  },
  {
    id: 'count',
    label: 'Applications',
    role: 'wide',
    render: ({ info }) => String(info?.applicationsCount ?? 0),
  },
  { id: 'project', label: 'Project', role: 'wide', render: ({ project }) => project },
];

export function ClustersSection() {
  useTitle('Clusters');
  const loaded = useLoaded(
    async (signal): Promise<readonly Cluster[]> =>
      (await api.get<ClusterList>('/v1/clusters', { signal })).items ?? [],
    [],
  );
  return (
    <>
      <SectionHeader title="Clusters">
        <Button icon="refresh" isBusy={loaded.isLoading && loaded.data !== undefined} onClick={loaded.reload}>
          Reload
        </Button>
      </SectionHeader>
      <SearchableList
        loaded={loaded}
        what="clusters"
        name="clusters"
        columns={COLUMNS}
        keyOf={({ server, project }) => `${project ?? ''} ${server}`}
        textOf={({ name, server, project }) => [name, server, project].join(' ')}
        empty={<Empty icon="cluster" title="No clusters that you may see" />}
      />
      <p class="section-hint">
        Clusters are added with <code>argocd cluster add</code>, or with a Secret that has the label{' '}
        <code>argocd.argoproj.io/secret-type: cluster</code>.
      </p>
    </>
  );
}

export function ClusterView({ server }: { server: string }) {
  const url = path`/v1/clusters/${server}`;
  const loaded = useLoaded((signal) => api.get<Cluster>(url, { query: { 'id.type': 'url' }, signal }), []);
  const { data: cluster } = loaded;
  const name = cluster?.name || server;
  useTitle(name);
  const object = cluster?.project ? `${cluster.project}/${server}` : server;
  const canEdit = useCan('clusters', 'update', object) ?? true;
  const canDelete = useCan('clusters', 'delete', object) ?? true;
  const [isEditing, setEditing] = useState(false);
  const [removal, setRemoval] = useState<Removal>();
  const invalidation = useAction();
  const invalidate = async (): Promise<void> => {
    loaded.set(await api.post<Cluster>(`${url}/invalidate-cache`, {}));
    notify(`Argo CD reads all resources of ${name} again`);
  };
  return (
    <>
      <nav class="breadcrumbs" aria-label="Where you are">
        <Link to="settings">Settings</Link>
        <span aria-hidden="true">/</span>
        <Link to="settings/clusters">Clusters</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{name}</span>
      </nav>
      <header class="view-header">
        <h1 tabIndex={-1}>{name}</h1>
        <div class="view-actions">
          <Button
            icon="refresh"
            isBusy={invalidation.isRunning}
            disabled={!canEdit}
            onClick={() => invalidation.run(invalidate)}
          >
            Read again
          </Button>
          <Button icon="edit" disabled={!canEdit || !cluster} onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Menu
            label="More actions"
            icon="more"
            items={[
              {
                label: 'Remove…',
                icon: 'trash',
                isDangerous: true,
                isDisabled: !canDelete,
                onSelect: () =>
                  setRemoval({
                    title: `Remove ${name}`,
                    action: 'Remove the cluster',
                    text: 'Argo CD can no longer deploy to it. What runs there stays.',
                    typed: name,
                    remove: async () => {
                      await api.delete(url);
                      notify(`Removed ${name}`);
                      navigate('settings/clusters');
                    },
                  }),
              },
            ]}
          />
        </div>
      </header>
      {invalidation.error !== undefined && (
        <Notice severity="error" title="The cluster could not be read again" />
      )}
      <Await loaded={loaded} what="the cluster">
        {(data) => <Facts cluster={data} />}
      </Await>
      {isEditing && cluster && (
        <EditDialog
          cluster={cluster}
          onSave={async (changed) => {
            loaded.set(
              await api.put<Cluster>(url, changed, {
                query: { updatedFields: ['name', 'namespaces', 'project', 'labels', 'annotations'] },
              }),
            );
            notify(`Saved ${changed.name}`);
          }}
          onClose={() => setEditing(false)}
        />
      )}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </>
  );
}

function Facts({ cluster }: { cluster: Cluster }) {
  const { server, namespaces = [], project, info, config, labels = {}, annotations = {} } = cluster;
  const state = connectionOf(cluster);
  const pairs = (values: Record<string, string>) =>
    Object.keys(values).length === 0 ? (
      <span class="muted">none</span>
    ) : (
      <dl class="pairs">
        {Object.entries(values).map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    );
  const facts = [
    ['Address', server],
    ['Kubernetes', info?.serverVersion || cluster.serverVersion || 'unknown'],
    ['Namespaces', namespaces.length === 0 ? 'all' : namespaces.join(', ')],
    ['Project', project || <span class="muted">any</span>],
    ['Applications', String(info?.applicationsCount ?? 0)],
    ['Resources', `${info?.cacheInfo?.resourcesCount ?? 0} of ${info?.cacheInfo?.apisCount ?? 0} kinds`],
    ['Read', <RelativeTime key="read" time={info?.cacheInfo?.lastCacheSyncTime} />],
    ['TLS', config?.tlsClientConfig?.insecure ? 'certificate is not checked' : 'certificate is checked'],
    ['Labels', pairs(labels)],
    ['Annotations', pairs(annotations)],
  ] as const;
  return (
    <section class="card stack" aria-label="Details">
      <p>
        <ConnectionBadge state={state} />
      </p>
      {state?.message && state.status === 'Failed' && (
        <Notice severity="error">
          <span class="long-text">{state.message}</span>
        </Notice>
      )}
      <dl class="facts">
        {facts.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}

function EditDialog({
  cluster,
  onSave,
  onClose,
}: {
  cluster: Cluster;
  onSave: (cluster: Cluster) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(cluster);
  const projects = useProjectNames();
  const set = (changes: Partial<Cluster>): void => setDraft({ ...draft, ...changes });
  return (
    <FormDialog
      title={`Edit ${cluster.name}`}
      action="Save"
      problem={draft.name.trim() === '' ? 'The cluster needs a name' : undefined}
      onClose={onClose}
      onSubmit={() =>
        onSave({ ...draft, namespaces: draft.namespaces?.map((item) => item.trim()).filter(Boolean) ?? [] })
      }
    >
      <TextField label="Name" value={draft.name} data-autofocus onChange={(name) => set({ name })} />
      <TextField
        label="Project"
        hint="Optional. Only its applications can use the cluster"
        suggestions={projects}
        value={draft.project ?? ''}
        onChange={(project) => set({ project })}
      />
      <TextsEditor
        title="Namespaces"
        hint="Without an entry Argo CD manages all namespaces"
        itemName="namespace"
        value={draft.namespaces}
        onChange={(namespaces) => set({ namespaces })}
      />
      <PairsEditor
        title="Labels"
        itemName="label"
        value={draft.labels}
        onChange={(labels) => set({ labels })}
      />
      <PairsEditor
        title="Annotations"
        itemName="annotation"
        value={draft.annotations}
        onChange={(annotations) => set({ annotations })}
      />
    </FormDialog>
  );
}
