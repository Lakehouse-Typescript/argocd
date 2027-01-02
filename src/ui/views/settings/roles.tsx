/** The roles of a project: what they may do, who has them, and their tokens. */
import { useState } from 'preact/hooks';
import type { ProjectRole } from '../../../api/types.ts';
import type { ProjectTokenResponse } from '../../../rpc/messages.ts';
import { api, location, notify } from '../../browser.tsx';
import { useStore } from '../../hooks.tsx';
import {
  formatPolicy,
  newPolicy,
  POLICY_ACTIONS,
  POLICY_RESOURCES,
  type Policy,
  parsePolicy,
} from '../../lib/policies.ts';
import { path } from '../../lib/request.ts';
import { Button, IconButton, RelativeTime } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { RowsEditor, TextField, TextsEditor } from '../../parts/form.tsx';
import { FormDialog, NewTokenDialog, type Removal, RemovalDialog } from './parts.tsx';
import { openTabItem, type ProjectProps } from './project-tab.ts';

export function RolesTab({ project, canEdit, update }: ProjectProps) {
  const { search } = useStore(location);
  const [tokenRole, setTokenRole] = useState<string>();
  const [removal, setRemoval] = useState<Removal>();
  const { name: projectName = '' } = project.metadata;
  const { roles = [] } = project.spec;
  const edited = roles.find(({ name }) => name === search.get('editRole'));
  const isNew = search.get('newRole') !== null;
  const create = (
    <Button icon="add" disabled={!canEdit} onClick={() => openTabItem('newRole', 'true')}>
      New role
    </Button>
  );
  const save = async (role: ProjectRole): Promise<void> => {
    await update((spec) => {
      const others = spec.roles ?? [];
      const index = others.findIndex(({ name }) => name === role.name);
      return { ...spec, roles: index === -1 ? [...others, role] : others.with(index, role) };
    });
    notify(`Saved the role ${role.name}`);
  };
  const tokensUrl = (role: string): string => path`/v1/projects/${projectName}/roles/${role}/token`;
  return (
    <div class="stack">
      {roles.length === 0 ? (
        <Empty icon="user" title="No roles" actions={create}>
          A role allows some actions in this project. Programs get it with a token, people by their groups.
        </Empty>
      ) : (
        <p>{create}</p>
      )}
      {roles.map((role) => (
        <RoleCard
          key={role.name}
          role={role}
          tokens={project.status?.jwtTokensByRole?.[role.name]?.items ?? role.jwtTokens ?? []}
          canEdit={canEdit}
          onEdit={() => openTabItem('editRole', role.name)}
          onNewToken={() => setTokenRole(role.name)}
          onDelete={() =>
            setRemoval({
              title: `Delete the role ${role.name}`,
              action: 'Delete the role',
              text: 'Its tokens stop working.',
              remove: () =>
                update((spec) => ({
                  ...spec,
                  roles: spec.roles?.filter(({ name }) => name !== role.name) ?? [],
                })),
            })
          }
          onDeleteToken={(issuedAt, label) =>
            setRemoval({
              title: `Delete the token ${label}`,
              action: 'Delete the token',
              text: 'Programs that use it lose their access at once.',
              remove: async () => {
                await api.delete(`${tokensUrl(role.name)}/${issuedAt}`);
                // The server has changed the project, so the newest version is shown again.
                await update((spec) => spec);
              },
            })
          }
        />
      ))}
      {(edited || isNew) && (
        <RoleDialog
          key={edited?.name ?? ''}
          projectName={projectName}
          role={edited}
          taken={roles.map(({ name }) => name)}
          onSave={save}
          onClose={() => openTabItem(edited ? 'editRole' : 'newRole', undefined)}
        />
      )}
      {tokenRole !== undefined && (
        <NewTokenDialog
          title={`New token for ${tokenRole}`}
          create={async (request) => {
            const { token = '' } = await api.post<ProjectTokenResponse>(tokensUrl(tokenRole), {
              project: projectName,
              role: tokenRole,
              ...request,
            });
            await update((spec) => spec);
            return token;
          }}
          onClose={() => setTokenRole(undefined)}
        />
      )}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </div>
  );
}

function RoleCard({
  role: { name, description, policies = [], groups = [] },
  tokens,
  canEdit,
  onEdit,
  onNewToken,
  onDelete,
  onDeleteToken,
}: {
  role: ProjectRole;
  tokens: readonly { iat: number; exp?: number; id?: string }[];
  canEdit: boolean;
  onEdit: () => void;
  onNewToken: () => void;
  onDelete: () => void;
  onDeleteToken: (issuedAt: number, label: string) => void;
}) {
  return (
    <section class="card stack" aria-label={`Role ${name}`}>
      <header class="card-header">
        <div>
          <h2>{name}</h2>
          <p class="muted">{description}</p>
        </div>
        {canEdit && (
          <div class="view-actions">
            <Button icon="edit" onClick={onEdit}>
              Edit
            </Button>
            <Button icon="key" onClick={onNewToken}>
              New token
            </Button>
            <IconButton label={`Delete the role ${name}`} icon="trash" onClick={onDelete} />
          </div>
        )}
      </header>
      <dl class="facts">
        <dt>May</dt>
        <dd>
          {policies.length === 0 && <span class="muted">nothing yet</span>}
          <ul>
            {policies.map((text) => {
              const policy = parsePolicy(text);
              return (
                <li key={text}>
                  {policy ? (
                    <>
                      {policy.effect === 'deny' && <strong>not </strong>}
                      {policy.action} {policy.resource} <span class="code-font">{policy.object}</span>
                    </>
                  ) : (
                    <span class="code-font">{text}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </dd>
        <dt>Groups</dt>
        <dd>{groups.length === 0 ? <span class="muted">none</span> : groups.join(', ')}</dd>
        <dt>Tokens</dt>
        <dd>
          {tokens.length === 0 && <span class="muted">none</span>}
          <TokenList tokens={tokens.map(({ iat, exp, id }) => ({ id, issuedAt: iat, expiresAt: exp }))}>
            {canEdit ? onDeleteToken : undefined}
          </TokenList>
        </dd>
      </dl>
    </section>
  );
}

interface TokenRow {
  readonly id: string | undefined;
  /** Seconds since 1970, as in the token itself. */
  readonly issuedAt: number;
  readonly expiresAt: number | undefined;
}

const timeOf = (seconds: number): string => new Date(seconds * 1000).toISOString();

/** Tokens with their times. The function deletes one of them. */
export function TokenList({
  tokens,
  children: onDelete,
}: {
  tokens: readonly TokenRow[];
  children: ((issuedAt: number, label: string) => void) | undefined;
}) {
  const sorted = [...tokens].sort((a, b) => b.issuedAt - a.issuedAt);
  return (
    <ul class="tokens">
      {sorted.map(({ id, issuedAt, expiresAt }) => {
        const label = id || String(issuedAt);
        const isExpired = expiresAt !== undefined && expiresAt !== 0 && expiresAt * 1000 < Date.now();
        return (
          <li key={label}>
            <span>
              <strong>{label}</strong>{' '}
              <span class="muted">
                made <RelativeTime time={timeOf(issuedAt)} />,{' '}
                {expiresAt ? (
                  <>
                    {isExpired ? 'expired' : 'expires'} <RelativeTime time={timeOf(expiresAt)} />
                  </>
                ) : (
                  'never expires'
                )}
              </span>
            </span>
            {onDelete && (
              <IconButton
                label={`Delete the token ${label}`}
                icon="trash"
                onClick={() => onDelete(issuedAt, label)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Rules that are no plain rules of a role are kept as they are. */
type Rule = Policy | string;

function RoleDialog({
  projectName,
  role,
  taken,
  onSave,
  onClose,
}: {
  projectName: string;
  role: ProjectRole | undefined;
  taken: readonly string[];
  onSave: (role: ProjectRole) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [groups, setGroups] = useState<readonly string[]>(role?.groups ?? []);
  const [rules, setRules] = useState<readonly Rule[]>(
    () => role?.policies?.map((text) => parsePolicy(text) ?? text) ?? [newPolicy(projectName)],
  );
  const problem = (): string | undefined => {
    if (name.trim() === '') return 'The role needs a name';
    if (!role && taken.includes(name.trim())) return 'There is a role with this name';
    return undefined;
  };
  const field = (key: 'resource' | 'action' | 'object' | 'effect', label: string) => ({
    label,
    render: (rule: Rule, set: (rule: Rule) => void, attributes: { 'aria-label': string }) => {
      if (typeof rule === 'string')
        return key === 'object' ? <input {...attributes} type="text" value={rule} readOnly /> : null;
      return (
        <input
          {...attributes}
          type="text"
          spellcheck={false}
          list={`policy-${key}`}
          value={rule[key]}
          onInput={(event) => set({ ...rule, [key]: event.currentTarget.value.trim() })}
        />
      );
    },
  });
  return (
    <FormDialog
      title={role ? `Edit the role ${role.name}` : 'New role'}
      action="Save"
      size="large"
      problem={problem()}
      onClose={onClose}
      onSubmit={() =>
        onSave({
          ...role,
          name: name.trim(),
          description,
          policies: rules.map((rule) =>
            typeof rule === 'string' ? rule : formatPolicy(projectName, name.trim(), rule),
          ),
          groups: groups.map((group) => group.trim()).filter(Boolean),
        })
      }
    >
      {!role && <TextField label="Name" value={name} data-autofocus onChange={setName} />}
      <TextField label="Description" value={description} onChange={setDescription} />
      <RowsEditor<Rule>
        title="What it may do"
        hint={`Objects have the form ${projectName}/name. * is any text`}
        itemName="rule"
        rows={rules}
        empty={newPolicy(projectName)}
        onChange={setRules}
        columns={[
          field('resource', 'Resource'),
          field('action', 'Action'),
          field('object', 'Object'),
          {
            label: 'Effect',
            render: (rule, set, attributes) =>
              typeof rule === 'string' ? null : (
                <select
                  {...attributes}
                  value={rule.effect}
                  onChange={(event) => set({ ...rule, effect: event.currentTarget.value })}
                >
                  <option value="allow">Allow</option>
                  <option value="deny">Deny</option>
                </select>
              ),
          },
        ]}
      />
      <datalist id="policy-resource">
        {POLICY_RESOURCES.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <datalist id="policy-action">
        {POLICY_ACTIONS.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <TextsEditor
        title="Groups"
        hint="People get the role when the login service puts them into one of these groups"
        itemName="group"
        value={groups}
        onChange={setGroups}
      />
    </FormDialog>
  );
}
