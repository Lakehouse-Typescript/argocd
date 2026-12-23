/** Local accounts, their tokens and passwords. */
import { useState } from 'preact/hooks';
import type { Account, AccountsList, CreateTokenResponse } from '../../../rpc/messages.ts';
import { api, linkTo, notify, session } from '../../browser.tsx';
import { useCan, useLoaded, useStore, useTitle } from '../../hooks.tsx';
import { path } from '../../lib/request.ts';
import { Button, Link } from '../../parts/controls.tsx';
import { Await, Empty } from '../../parts/feedback.tsx';
import { ToneBadge } from '../../parts/status.tsx';
import type { Column } from '../../parts/table.tsx';
import { PasswordDialog } from '../password.tsx';
import { NewTokenDialog, type Removal, RemovalDialog, SearchableList, SectionHeader } from './parts.tsx';
import { TokenList } from './roles.tsx';

const CAPABILITIES: Readonly<Record<string, string>> = { login: 'Log in', apiKey: 'Tokens' };
const capabilitiesOf = ({ capabilities = [] }: Account): string =>
  capabilities.map((item) => CAPABILITIES[item] ?? item).join(', ');

const EnabledBadge = ({ account: { enabled } }: { account: Account }) => (
  <ToneBadge tone={enabled ? 'good' : 'paused'}>{enabled ? 'Enabled' : 'Disabled'}</ToneBadge>
);

const COLUMNS: readonly Column<Account>[] = [
  {
    id: 'name',
    label: 'Name',
    role: 'main',
    render: ({ name = '' }) => (
      <Link to={linkTo({ view: 'settings', section: 'accounts', item: name })} class="cell-main">
        {name}
      </Link>
    ),
  },
  { id: 'state', label: 'State', render: (account) => <EnabledBadge account={account} /> },
  { id: 'kind', label: 'May use', render: capabilitiesOf },
  { id: 'count', label: 'Tokens', role: 'wide', render: ({ tokens }) => String(tokens?.length ?? 0) },
];

export function AccountsSection() {
  useTitle('Accounts');
  const loaded = useLoaded(
    async (signal): Promise<readonly Account[]> =>
      (await api.get<AccountsList>('/v1/account', { signal })).items ?? [],
    [],
  );
  return (
    <>
      <SectionHeader title="Accounts" />
      <SearchableList
        loaded={loaded}
        what="accounts"
        name="accounts"
        columns={COLUMNS}
        keyOf={({ name = '' }) => name}
        textOf={({ name = '' }) => name}
        empty={<Empty icon="user" title="No accounts that you may see" />}
      />
      <p class="section-hint">
        Accounts are added in the ConfigMap <code>argocd-cm</code>. People who come from a login service do
        not appear here.
      </p>
    </>
  );
}

export function AccountView({ name }: { name: string }) {
  useTitle(name);
  const url = path`/v1/account/${name}`;
  const loaded = useLoaded((signal) => api.get<Account>(url, { signal }), []);
  const canEdit = useCan('accounts', 'update', name) ?? true;
  const isSelf = useStore(session)?.user.username === name;
  const [open, setOpen] = useState<'token' | 'password'>();
  const [removal, setRemoval] = useState<Removal>();
  const { capabilities = [] } = loaded.data ?? {};
  return (
    <>
      <nav class="breadcrumbs" aria-label="Where you are">
        <Link to="settings">Settings</Link>
        <span aria-hidden="true">/</span>
        <Link to="settings/accounts">Accounts</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{name}</span>
      </nav>
      <header class="view-header">
        <h1 tabIndex={-1}>{name}</h1>
        <div class="view-actions">
          {capabilities.includes('login') && (
            <Button disabled={!canEdit && !isSelf} onClick={() => setOpen('password')}>
              Change the password
            </Button>
          )}
          {capabilities.includes('apiKey') && (
            <Button icon="key" disabled={!canEdit && !isSelf} onClick={() => setOpen('token')}>
              New token
            </Button>
          )}
        </div>
      </header>
      <Await loaded={loaded} what="the account">
        {(account) => (
          <section class="card" aria-label="Details">
            <dl class="facts">
              <dt>State</dt>
              <dd>
                <EnabledBadge account={account} />
              </dd>
              <dt>May use</dt>
              <dd>{capabilitiesOf(account) || <span class="muted">nothing</span>}</dd>
              <dt>Tokens</dt>
              <dd>
                {(account.tokens ?? []).length === 0 && <span class="muted">none</span>}
                <TokenList
                  tokens={(account.tokens ?? []).map(({ id, issuedAt = 0, expiresAt }) => ({
                    id,
                    issuedAt,
                    expiresAt,
                  }))}
                >
                  {(_, id) =>
                    setRemoval({
                      title: `Delete the token ${id}`,
                      action: 'Delete the token',
                      text: 'Programs that use it lose their access at once.',
                      remove: async () => {
                        await api.delete(url + path`/token/${id}`);
                        loaded.reload();
                      },
                    })
                  }
                </TokenList>
              </dd>
            </dl>
          </section>
        )}
      </Await>
      {open === 'token' && (
        <NewTokenDialog
          title={`New token for ${name}`}
          create={async (request) => {
            const { token = '' } = await api.post<CreateTokenResponse>(`${url}/token`, { name, ...request });
            loaded.reload();
            return token;
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
      {open === 'password' && (
        <PasswordDialog
          name={name}
          isSelf={isSelf}
          onChanged={() => notify(`Changed the password of ${name}`)}
          onClose={() => setOpen(undefined)}
        />
      )}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </>
  );
}
