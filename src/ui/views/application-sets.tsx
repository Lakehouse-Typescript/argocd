/** ApplicationSets: the list, and what each of them generates. */
import { useMemo, useState } from 'preact/hooks';
import type { Application, ApplicationSet, ApplicationSetApplicationStatus } from '../../api/types.ts';
import { errorMessage } from '../../errors.ts';
import type { ApplicationSetGenerateResponse } from '../../rpc/messages.ts';
import { useApplicationSets, useApplications } from '../application-list-store.tsx';
import { api, applicationLink, linkTo, location, navigate, notify, setParameters } from '../browser.tsx';
import { useAction, useCan, useLoaded, useStore, useTitle } from '../hooks.tsx';
import { healthOf, keyOf, setHealthOf, syncStatusOf } from '../lib/application.ts';
import { readDocument, withoutServerFields } from '../lib/documents.ts';
import { path } from '../lib/request.ts';
import { CodeEditor } from '../parts/code.tsx';
import { Button, Link, Menu, RelativeTime, Tabs } from '../parts/controls.tsx';
import { ConfirmDialog, Dialog, Empty, LoadError, Loading, Notice } from '../parts/feedback.tsx';
import { SearchField } from '../parts/form.tsx';
import { HealthBadge, SyncBadge, ToneBadge } from '../parts/status.tsx';
import { type Column, Table } from '../parts/table.tsx';
import { EventsView } from './events.tsx';
import { ObjectEditor } from './object-editor.tsx';

const projectOf = ({ spec }: ApplicationSet): string => spec.template.spec.project;
const rbacName = (set: ApplicationSet): string =>
  [projectOf(set), set.metadata.namespace, set.metadata.name].filter(Boolean).join('/');
const setLink = ({ metadata: { name = '', namespace } }: ApplicationSet, parameters = {}): string =>
  linkTo({ view: 'application-set', name, namespace }, parameters);

/** The generators that a set has, in the words of its spec. */
const generatorsOf = ({ spec }: ApplicationSet): string =>
  [
    ...new Set(
      (spec.generators ?? []).flatMap((generator) =>
        Object.keys(generator).filter((key) => key !== 'selector'),
      ),
    ),
  ].join(', ');

const COLUMNS: readonly Column<ApplicationSet>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: (set) => (
      <>
        <Link to={setLink(set)} class="cell-main">
          {set.metadata.name}
        </Link>
        <span class="cell-more">Project {projectOf(set)}</span>
      </>
    ),
  },
  { id: 'health', label: 'Health', render: (set) => <HealthBadge status={setHealthOf(set)} /> },
  {
    id: 'count',
    label: 'Applications',
    render: ({ status }) => `${status?.resourcesCount ?? status?.resources?.length ?? 0}`,
  },
  { id: 'generators', label: 'Generators', role: 'wide', render: generatorsOf },
  {
    id: 'created',
    label: 'Created',
    role: 'wide',
    render: ({ metadata }) => <RelativeTime time={metadata.creationTimestamp} />,
  },
];

export function ApplicationSetsView() {
  useTitle('ApplicationSets');
  const { search } = useStore(location);
  const { items, isLoaded, error } = useApplicationSets();
  const words = (search.get('search') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const sets = [...items.values()]
    .filter((set) => {
      const text = `${set.metadata.name} ${projectOf(set)}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const isNew = search.get('new') !== null;
  const create = (
    <Button look="primary" icon="add" onClick={() => setParameters({ new: 'true' })}>
      New ApplicationSet
    </Button>
  );
  return (
    <>
      <header class="view-header">
        <h1 tabIndex={-1}>ApplicationSets</h1>
        <div class="view-actions">{create}</div>
      </header>
      {error !== undefined && <LoadError error={error} title="Cannot load the ApplicationSets" />}
      {!isLoaded && error === undefined && <Loading label="Loading the ApplicationSets" />}
      {isLoaded && items.size === 0 && (
        <Empty icon="applicationSet" title="No ApplicationSets" actions={create}>
          An ApplicationSet makes many applications from one template, for example one for each cluster.
        </Empty>
      )}
      {items.size > 0 && (
        <>
          <div class="toolbar">
            <SearchField
              label="Search name or project"
              value={search.get('search') ?? ''}
              onChange={(value) => setParameters({ search: value }, { replace: true })}
            />
          </div>
          {sets.length === 0 ? (
            <Empty icon="search" title="No ApplicationSet fits the search" />
          ) : (
            <Table label="ApplicationSets" name="sets" columns={COLUMNS} rows={sets} keyOf={keyOf} />
          )}
        </>
      )}
      {isNew && <SetDialog onClose={() => setParameters({ new: undefined })} />}
    </>
  );
}

const EXAMPLE = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: guestbook
spec:
  goTemplate: true
  goTemplateOptions:
  - missingkey=error
  generators:
  - list:
      elements:
      - environment: staging
      - environment: production
  template:
    metadata:
      name: guestbook-{{.environment}}
    spec:
      project: default
      source:
        repoURL: https://git.example.com/guestbook.git
        targetRevision: HEAD
        path: environments/{{.environment}}
      destination:
        name: in-cluster
        namespace: guestbook-{{.environment}}
`;

const SETS_URL = '/v1/applicationsets';

/** Shows which applications a set would make, without making them. */
async function preview(applicationSet: ApplicationSet): Promise<Application[]> {
  const { applications = [] } = await api.post<ApplicationSetGenerateResponse>(`${SETS_URL}/generate`, {
    applicationSet,
  });
  return applications;
}

function SetDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState(EXAMPLE);
  const [generated, setGenerated] = useState<readonly Application[]>();
  const { isRunning, error, run, reset } = useAction();
  const { set, problem } = useMemo(() => {
    try {
      return { set: readDocument('ApplicationSet', text) };
    } catch (failure) {
      return { problem: errorMessage(failure) };
    }
  }, [text]);
  return (
    <Dialog
      title="New ApplicationSet"
      size="large"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button onClick={() => set && run(async () => setGenerated(await preview(set)))}>
            Show what it makes
          </Button>
          <Button
            look="primary"
            isBusy={isRunning}
            aria-disabled={set === undefined || undefined}
            onClick={() =>
              set &&
              run(async () => {
                const created = await api.post<ApplicationSet>(SETS_URL, set);
                notify(`Created ${created.metadata.name}`);
                navigate(setLink(created));
              })
            }
          >
            Create
          </Button>
        </>
      }
    >
      <div class="stack">
        {error !== undefined && (
          <Notice severity="error" title="That did not work">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
        {generated && <Generated applications={generated} />}
        <CodeEditor
          label="ApplicationSet as YAML"
          value={text}
          error={problem}
          onChange={(next) => {
            setText(next);
            setGenerated(undefined);
            reset();
          }}
        />
      </div>
    </Dialog>
  );
}

const Generated = ({ applications }: { applications: readonly Application[] }) => (
  <Notice
    severity="info"
    title={
      applications.length === 0
        ? 'It makes no applications'
        : `It makes ${applications.length} ${applications.length === 1 ? 'application' : 'applications'}`
    }
  >
    <ul class="danger-list">
      {applications.map(({ metadata, spec }) => (
        <li key={metadata.name}>
          <strong>{metadata.name}</strong>{' '}
          <span class="muted">
            to {spec.destination.name || spec.destination.server}
            {spec.destination.namespace && ` / ${spec.destination.namespace}`}
          </span>
        </li>
      ))}
    </ul>
  </Notice>
);

const PAGES = [
  { id: 'applications', label: 'Applications' },
  { id: 'events', label: 'Events' },
  { id: 'configuration', label: 'Configuration' },
] as const;

export function ApplicationSetView({ name, namespace }: { name: string; namespace: string | undefined }) {
  useTitle(name);
  const { search } = useStore(location);
  const { items } = useApplicationSets();
  const url = path`/v1/applicationsets/${name}`;
  const query = { appsetNamespace: namespace };
  const loaded = useLoaded((signal) => api.get<ApplicationSet>(url, { query, signal }), []);
  const [isDeleting, setDeleting] = useState(false);
  const [generated, setGenerated] = useState<readonly Application[]>();
  const { isRunning, error, run } = useAction();
  const { metadata } = loaded.data ?? {};
  // The list is kept up to date by a stream.
  const set = (metadata && items.get(keyOf({ metadata }))) ?? loaded.data;
  const canEdit = useCan('applicationsets', 'update', set && rbacName(set)) ?? true;
  const canDelete = useCan('applicationsets', 'delete', set && rbacName(set)) ?? true;
  const page = PAGES.find(({ id }) => id === search.get('page'))?.id ?? 'applications';
  if (!set)
    return loaded.error === undefined ? (
      <Loading label={`Loading ${name}`} />
    ) : (
      <LoadError error={loaded.error} title={`Cannot load ${name}`} onRetry={loaded.reload} />
    );
  const problems = (set.status?.conditions ?? []).filter(({ type, status }) =>
    ['ErrorOccurred', 'InvalidRolloutConfig'].includes(type) ? status === 'True' : status === 'False',
  );
  return (
    <div class="application">
      <nav class="breadcrumbs" aria-label="Where you are">
        <Link to="applicationsets">ApplicationSets</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{name}</span>
      </nav>
      <header class="view-header application-header">
        <h1 tabIndex={-1}>{name}</h1>
        <div class="view-actions">
          <Button isBusy={isRunning} onClick={() => run(async () => setGenerated(await preview(set)))}>
            Preview
          </Button>
          <Menu
            label="More actions"
            icon="more"
            items={[
              {
                label: 'Delete…',
                icon: 'trash',
                isDangerous: true,
                isDisabled: !canDelete,
                onSelect: () => setDeleting(true),
              },
            ]}
          />
        </div>
      </header>
      <div class="stack conditions">
        {error !== undefined && (
          <Notice severity="error" title="The applications could not be generated">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
        {generated && <Generated applications={generated} />}
        {problems.map(({ type, message, reason, lastTransitionTime }) => (
          <Notice
            key={type}
            severity={type === 'ResourcesUpToDate' ? 'warning' : 'error'}
            title={
              <>
                {reason}{' '}
                <small class="muted">
                  <RelativeTime time={lastTransitionTime} />
                </small>
              </>
            }
          >
            <span class="long-text condition-text">{message}</span>
          </Notice>
        ))}
      </div>
      <section class="status-strip" aria-label="Status">
        <div>
          <h2>Health</h2>
          <HealthBadge status={setHealthOf(set)} />
          <p class="muted clipped">{set.status?.health?.message}</p>
        </div>
        <div>
          <h2>Makes</h2>
          <strong>{countOf(set)}</strong>
          <p class="muted">from {generatorsOf(set) || 'no generator'}</p>
        </div>
        <div>
          <h2>Project</h2>
          <Link to={linkTo({ view: 'settings', section: 'projects', item: projectOf(set) })}>
            {projectOf(set)}
          </Link>
          <p class="muted">
            created <RelativeTime time={set.metadata.creationTimestamp} />
          </p>
        </div>
      </section>
      <Tabs
        label={`Parts of ${name}`}
        current={page}
        tabs={PAGES.map((tab) => ({
          ...tab,
          to: setLink(set, tab.id === 'applications' ? {} : { page: tab.id }),
        }))}
      />
      <div class="application-content">
        {page === 'applications' && <GeneratedApplications set={set} />}
        {page === 'events' && (
          <EventsView url={`${url}/events`} query={query} version={set.metadata.resourceVersion ?? ''} />
        )}
        {page === 'configuration' && (
          <ObjectEditor
            kind="ApplicationSet"
            object={set}
            canEdit={canEdit}
            load={() => api.get<ApplicationSet>(url, { query })}
            save={(changed) =>
              api.post<ApplicationSet>(SETS_URL, withoutServerFields(changed), { query: { upsert: true } })
            }
            onSaved={loaded.set}
            note={
              <p class="field-hint">
                The server keeps labels and annotations that you take out here. It only adds and changes them.
              </p>
            }
          />
        )}
      </div>
      {isDeleting && <DeleteDialog set={set} onClose={() => setDeleting(false)} />}
    </div>
  );
}

const countOf = ({ status }: ApplicationSet): string => {
  const count = status?.resourcesCount ?? status?.resources?.length ?? 0;
  return `${count} ${count === 1 ? 'application' : 'applications'}`;
};

interface GeneratedRow {
  readonly name: string;
  readonly namespace: string | undefined;
  readonly application: Application | undefined;
  readonly step: ApplicationSetApplicationStatus | undefined;
}

const STEP_TONES = {
  Waiting: 'neutral',
  Pending: 'moving',
  Progressing: 'moving',
  Healthy: 'good',
} as const;

const GENERATED_COLUMNS: readonly Column<GeneratedRow>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: ({ name, namespace }) => (
      <Link to={applicationLink({ name, ...(namespace ? { namespace } : {}) })} class="cell-main">
        {name}
      </Link>
    ),
  },
  {
    id: 'health',
    label: 'Health',
    render: ({ application }) => application && <HealthBadge status={healthOf(application)} />,
  },
  {
    id: 'sync',
    label: 'Sync',
    render: ({ application }) => application && <SyncBadge status={syncStatusOf(application)} />,
  },
];
const STEP_COLUMN: Column<GeneratedRow> = {
  id: 'step',
  label: 'Rollout',
  render: ({ step }) =>
    step && (
      <ToneBadge tone={STEP_TONES[step.status]} title={step.message}>
        Step {step.step}, {step.status}
      </ToneBadge>
    ),
};

function GeneratedApplications({ set }: { set: ApplicationSet }) {
  const { items } = useApplications();
  const { resources = [], applicationStatus = [] } = set.status ?? {};
  if (resources.length === 0)
    return (
      <Empty icon="application" title="No applications">
        The generators have found nothing yet.
      </Empty>
    );
  const steps = new Map(applicationStatus.map((step) => [step.application, step]));
  const rows = resources
    .map(({ name = '', namespace }): GeneratedRow => {
      const metadata = { name, ...(namespace ? { namespace } : {}) };
      return { name, namespace, application: items.get(keyOf({ metadata })), step: steps.get(name) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const columns = steps.size > 0 ? [...GENERATED_COLUMNS, STEP_COLUMN] : GENERATED_COLUMNS;
  return (
    <Table
      label="Generated applications"
      name="generated"
      columns={columns}
      rows={rows}
      keyOf={({ name }) => name}
    />
  );
}

function DeleteDialog({ set, onClose }: { set: ApplicationSet; onClose: () => void }) {
  const { name = '', namespace } = set.metadata;
  const isKeeping = set.spec.syncPolicy?.preserveResourcesOnDeletion ?? false;
  return (
    <ConfirmDialog
      title={`Delete ${name}`}
      action="Delete the ApplicationSet"
      typed={name}
      onConfirm={async () => {
        await api.delete(path`/v1/applicationsets/${name}`, { query: { appsetNamespace: namespace } });
        notify(`Deleting ${name}`);
        navigate('applicationsets');
      }}
      onClose={onClose}
    >
      <Notice severity="warning">
        Its {countOf(set)} are deleted with it
        {isKeeping
          ? '. What they have created in the clusters stays.'
          : ', and what they have created in the clusters.'}
      </Notice>
    </ConfirmDialog>
  );
}
