/** Repositories and credentials that many repositories share. */
import { useState } from 'preact/hooks';
import type {
  ConnectionState,
  RepoCreds,
  RepoCredsList,
  Repository,
  RepositoryList,
} from '../../../api/types.ts';
import { api, linkTo, location, notify, setParameters, settings } from '../../browser.tsx';
import { useAction, useLoaded, useStore, useTitle } from '../../hooks.tsx';
import { credentialsOf, methodOf, type RepositoryDraft, repositoryOf } from '../../lib/repositories.ts';
import { path } from '../../lib/request.ts';
import { Button, Choice, Link, Menu, type MenuItem } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { ToneBadge } from '../../parts/status.tsx';
import type { Column } from '../../parts/table.tsx';
import { type Removal, RemovalDialog, SearchableList, SectionHeader } from './parts.tsx';
import { RepositoryDialog } from './repository-form.tsx';

const TYPES: Readonly<Record<string, string>> = { git: 'Git', helm: 'Helm', oci: 'OCI' };
const typeOf = ({ type }: { type?: string }): string => TYPES[type || 'git'] ?? type ?? '';

/** The state of a connection as Argo CD writes it. */
export function ConnectionBadge({ state }: { state: ConnectionState | undefined }) {
  const status = state?.status ?? 'Unknown';
  if (status === 'Successful') return <ToneBadge tone="good">Connected</ToneBadge>;
  if (status === 'Failed')
    return (
      <ToneBadge tone="bad" title={state?.message}>
        Failed
      </ToneBadge>
    );
  return (
    <ToneBadge tone="neutral" title={state?.message}>
      Unknown
    </ToneBadge>
  );
}

/** What is open in a dialog. */
interface Edited {
  readonly isTemplate: boolean;
  /** Undefined for something new. */
  readonly draft: RepositoryDraft | undefined;
}

export function RepositoriesSection() {
  useTitle('Repositories');
  const { search } = useStore(location);
  const [isWriting, setWriting] = useState(false);
  const [edited, setEdited] = useState<Edited | undefined>(() =>
    search.get('addRepo') === null ? undefined : { isTemplate: false, draft: undefined },
  );
  const [removal, setRemoval] = useState<Removal>();
  const refreshing = useAction();
  const prefix = isWriting ? 'write-' : '';
  const repositoriesUrl = `/v1/${prefix}repositories`;
  const credentialsUrl = `/v1/${prefix}repocreds`;
  const list = async (signal?: AbortSignal, forceRefresh = false): Promise<readonly Repository[]> => {
    const { items } = await api.get<RepositoryList>(repositoriesUrl, {
      ...(forceRefresh ? { query: { forceRefresh } } : {}),
      ...(signal ? { signal } : {}),
    });
    return items ?? [];
  };
  const repositories = useLoaded((signal) => list(signal), [], repositoriesUrl);
  const credentials = useLoaded(
    async (signal): Promise<readonly RepoCreds[]> =>
      (await api.get<RepoCredsList>(credentialsUrl, { signal })).items ?? [],
    [],
    credentialsUrl,
  );
  const save = async (
    { isTemplate, draft }: Edited,
    next: RepositoryDraft,
    method: Parameters<typeof repositoryOf>[1],
  ) => {
    const body = isTemplate ? credentialsOf(next, method) : repositoryOf(next, method);
    const url = isTemplate ? credentialsUrl : repositoriesUrl;
    const address = 'repo' in body ? body.repo : body.url;
    if (draft) await api.put(url + path`/${address}`, body);
    else await api.post(url, body);
    (isTemplate ? credentials : repositories).reload();
    notify(draft ? `Saved ${address}` : `Added ${address}`);
  };
  const removeItem = (url: string, address: string, project = '', isTemplate = false): MenuItem => ({
    label: 'Remove…',
    icon: 'trash',
    isDangerous: true,
    onSelect: () =>
      setRemoval({
        title: `Remove ${address}`,
        action: 'Remove',
        text: isTemplate
          ? 'Repositories without credentials of their own can no longer use these.'
          : 'Applications that need its credentials can no longer be compared. The repository itself stays as it is.',
        remove: async () => {
          await api.delete(url + path`/${address}`, { query: { appProject: project } });
          (isTemplate ? credentials : repositories).reload();
          notify(`Removed ${address}`);
        },
      }),
  });
  const columns: readonly Column<Repository>[] = [
    {
      id: 'name',
      label: 'Repository',
      role: 'main',
      render: (repository) => (
        <>
          <button
            type="button"
            class="link-button cell-main"
            onClick={() => setEdited({ isTemplate: false, draft: { ...repository, url: repository.repo } })}
          >
            {repository.name || repository.repo}
          </button>
          {repository.name && <span class="cell-more">{repository.repo}</span>}
        </>
      ),
    },
    {
      id: 'state',
      label: 'Connection',
      render: ({ connectionState }) => <ConnectionBadge state={connectionState} />,
    },
    { id: 'short', label: 'Type', render: typeOf },
    { id: 'project', label: 'Project', role: 'wide', render: ({ project }) => project },
    {
      id: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      role: 'actions',
      render: (repository) => (
        <Menu
          label={`Actions for ${repository.name || repository.repo}`}
          icon="more"
          look="quiet"
          items={[
            {
              label: 'Edit',
              icon: 'edit',
              onSelect: () =>
                setEdited({ isTemplate: false, draft: { ...repository, url: repository.repo } }),
            },
            removeItem(repositoriesUrl, repository.repo, repository.project),
          ]}
        />
      ),
    },
  ];
  const credentialColumns: readonly Column<RepoCreds>[] = [
    {
      id: 'name',
      label: 'Addresses that start with',
      role: 'main',
      render: (item) => (
        <button
          type="button"
          class="link-button cell-main"
          onClick={() => setEdited({ isTemplate: true, draft: item })}
        >
          {item.url}
        </button>
      ),
    },
    { id: 'short', label: 'Type', render: typeOf },
    {
      id: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      role: 'actions',
      render: (item) => (
        <Menu
          label={`Actions for ${item.url}`}
          icon="more"
          look="quiet"
          items={[
            { label: 'Edit', icon: 'edit', onSelect: () => setEdited({ isTemplate: true, draft: item }) },
            removeItem(credentialsUrl, item.url, '', true),
          ]}
        />
      ),
    },
  ];
  const add = (
    <Button look="primary" icon="add" onClick={() => setEdited({ isTemplate: false, draft: undefined })}>
      Add a repository
    </Button>
  );
  const failed =
    repositories.data?.filter(({ connectionState }) => connectionState?.status === 'Failed') ?? [];
  return (
    <>
      <SectionHeader title="Repositories">
        <Button
          icon="refresh"
          isBusy={refreshing.isRunning}
          onClick={() => refreshing.run(async () => repositories.set(await list(undefined, true)))}
        >
          Test the connections
        </Button>
        {add}
      </SectionHeader>
      {settings().hydratorEnabled && (
        <p class="section-choice">
          <Choice<'read' | 'write'>
            label="Credentials for"
            value={isWriting ? 'write' : 'read'}
            options={[
              { value: 'read', label: 'For reading' },
              { value: 'write', label: 'For writing' },
            ]}
            onChange={(value) => setWriting(value === 'write')}
          />
        </p>
      )}
      <SearchableList
        loaded={repositories}
        what="repositories"
        name="repositories"
        columns={columns}
        keyOf={({ repo, project }) => `${project ?? ''} ${repo}`}
        textOf={({ name, repo, project, type }) => [name, repo, project, type].join(' ')}
        empty={
          <Empty icon="repository" title="No repositories" actions={add}>
            Public repositories work without being added here.
          </Empty>
        }
      />
      {failed.length > 0 && (
        <ul class="failures">
          {failed.map(({ repo, connectionState }) => (
            <li key={repo}>
              <strong>{repo}</strong>
              <span class="muted long-text">{connectionState?.message}</span>
            </li>
          ))}
        </ul>
      )}
      <header class="view-header section-part">
        <div>
          <h2>Shared credentials</h2>
          <p class="muted">For all repositories whose address starts with the same text</p>
        </div>
        <div class="view-actions">
          <Button icon="add" onClick={() => setEdited({ isTemplate: true, draft: undefined })}>
            Add credentials
          </Button>
        </div>
      </header>
      <SearchableList
        loaded={credentials}
        what="credentials"
        name="credentials"
        columns={credentialColumns}
        keyOf={({ url }) => url}
        textOf={({ url }) => url}
        empty={<p class="muted">There are none.</p>}
      />
      {edited && (
        <RepositoryDialog
          isTemplate={edited.isTemplate}
          draft={edited.draft}
          method={methodOf(edited.draft ?? {})}
          onSave={(next, method) => save(edited, next, method)}
          onClose={() => {
            setEdited(undefined);
            if (search.get('addRepo') !== null) setParameters({ addRepo: undefined }, { replace: true });
          }}
        />
      )}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
      <p class="section-hint">
        Servers of repositories are checked with{' '}
        <Link to={linkTo({ view: 'settings', section: 'certs', item: undefined })}>
          certificates and known hosts
        </Link>
        .
      </p>
    </>
  );
}
