/** Public keys that verify the signatures of commits. */
import { useState } from 'preact/hooks';
import type { GnuPGPublicKey, GnuPGPublicKeyList } from '../../../api/types.ts';
import type { GnuPGPublicKeyCreateResponse } from '../../../rpc/messages.ts';
import { api, notify } from '../../browser.tsx';
import { useLoaded, useTitle } from '../../hooks.tsx';
import { Button, IconButton } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { TextArea } from '../../parts/form.tsx';
import type { Column } from '../../parts/table.tsx';
import { FormDialog, type Removal, RemovalDialog, SearchableList, SectionHeader } from './parts.tsx';

const URL = '/v1/gpgkeys';

export function KeysSection() {
  useTitle('GnuPG keys');
  const loaded = useLoaded(
    async (signal): Promise<readonly GnuPGPublicKey[]> =>
      (await api.get<GnuPGPublicKeyList>(URL, { signal })).items ?? [],
    [],
  );
  const [isAdding, setAdding] = useState(false);
  const [removal, setRemoval] = useState<Removal>();
  const columns: readonly Column<GnuPGPublicKey>[] = [
    {
      id: 'name',
      label: 'Owner',
      role: 'main',
      render: ({ owner, fingerprint }) => (
        <>
          <span class="cell-main">{owner || 'unknown'}</span>
          <span class="cell-more code-font" title={fingerprint}>
            {fingerprint}
          </span>
        </>
      ),
    },
    { id: 'kind', label: 'Key ID', render: ({ keyID }) => <span class="code-font">{keyID}</span> },
    { id: 'short', label: 'Type', role: 'wide', render: ({ subType }) => subType },
    {
      id: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      role: 'actions',
      render: ({ keyID }) => (
        <IconButton
          label={`Remove the key ${keyID}`}
          icon="trash"
          onClick={() =>
            setRemoval({
              title: `Remove the key ${keyID}`,
              action: 'Remove',
              text: 'Commits that are signed with it are no longer trusted. Projects that demand it no longer sync.',
              remove: async () => {
                await api.delete(URL, { query: { keyID } });
                notify(`Removed ${keyID}`);
                loaded.reload();
              },
            })
          }
        />
      ),
    },
  ];
  const add = (
    <Button look="primary" icon="add" onClick={() => setAdding(true)}>
      Add a key
    </Button>
  );
  return (
    <>
      <SectionHeader title="GnuPG keys">{add}</SectionHeader>
      <SearchableList
        loaded={loaded}
        what="keys"
        name="keys"
        columns={columns}
        keyOf={({ keyID }) => keyID}
        textOf={({ keyID, owner, fingerprint }) => [keyID, owner, fingerprint].join(' ')}
        empty={
          <Empty icon="key" title="No keys" actions={add}>
            Projects can demand that commits are signed with one of the keys that you add here.
          </Empty>
        }
      />
      {isAdding && <KeyDialog onAdded={loaded.reload} onClose={() => setAdding(false)} />}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </>
  );
}

function KeyDialog({ onAdded, onClose }: { onAdded: () => void; onClose: () => void }) {
  const [keyData, setKeyData] = useState('');
  return (
    <FormDialog
      title="Add a key"
      action="Add"
      problem={
        keyData.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----')
          ? undefined
          : 'Paste a public key as ASCII armor'
      }
      onClose={onClose}
      onSubmit={async () => {
        const { created, skipped = [] } = await api.post<GnuPGPublicKeyCreateResponse>(URL, { keyData });
        const added = created?.items ?? [];
        notify(
          added.length === 1 ? `Added ${added[0]?.keyID}` : `Added ${added.length} keys`,
          skipped.length > 0 ? `Already there: ${skipped.join(', ')}` : undefined,
        );
        onAdded();
      }}
    >
      <TextArea
        label="Public key"
        rows={12}
        placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----"
        value={keyData}
        data-autofocus
        onChange={setKeyData}
      />
    </FormDialog>
  );
}
