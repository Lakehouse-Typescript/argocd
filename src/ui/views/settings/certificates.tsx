/** How the servers of repositories prove who they are: TLS certificates and the known hosts of SSH. */
import { useState } from 'preact/hooks';
import type { RepositoryCertificate, RepositoryCertificateList } from '../../../api/types.ts';
import { api, notify } from '../../browser.tsx';
import { useLoaded, useTitle } from '../../hooks.tsx';
import { parseKnownHosts, toBase64 } from '../../lib/known-hosts.ts';
import { Button, IconButton } from '../../parts/controls.tsx';
import { Empty } from '../../parts/feedback.tsx';
import { TextArea, TextField } from '../../parts/form.tsx';
import type { Column } from '../../parts/table.tsx';
import { FormDialog, type Removal, RemovalDialog, SearchableList, SectionHeader } from './parts.tsx';

const URL = '/v1/certificates';
const NAMES: Readonly<Record<string, string>> = { ssh: 'SSH', https: 'TLS' };

export function CertificatesSection() {
  useTitle('Certificates and known hosts');
  const loaded = useLoaded(
    async (signal): Promise<readonly RepositoryCertificate[]> =>
      (await api.get<RepositoryCertificateList>(URL, { signal })).items ?? [],
    [],
  );
  const [isAdding, setAdding] = useState<'tls' | 'ssh'>();
  const [removal, setRemoval] = useState<Removal>();
  const add = async (items: RepositoryCertificate[]): Promise<void> => {
    await api.post(URL, { items }, { query: { upsert: true } });
    notify(items.length === 1 ? `Added ${items[0]?.serverName}` : `Added ${items.length} entries`);
    loaded.reload();
  };
  const columns: readonly Column<RepositoryCertificate>[] = [
    {
      id: 'name',
      label: 'Server',
      role: 'main',
      render: ({ serverName, certInfo }) => (
        <>
          <span class="cell-main">{serverName}</span>
          <span class="cell-more" title={certInfo}>
            {certInfo}
          </span>
        </>
      ),
    },
    {
      id: 'kind',
      label: 'Type',
      render: ({ certType, certSubType }) => `${NAMES[certType] ?? certType} ${certSubType}`,
    },
    {
      id: 'actions',
      label: 'Actions',
      isUnlabelled: true,
      role: 'actions',
      render: ({ serverName, certType, certSubType }) => (
        <IconButton
          label={`Remove ${serverName} ${certSubType}`}
          icon="trash"
          onClick={() =>
            setRemoval({
              title: `Remove ${serverName}`,
              action: 'Remove',
              text: 'Repositories on this server may no longer be reachable.',
              remove: async () => {
                await api.delete(URL, { query: { hostNamePattern: serverName, certType, certSubType } });
                notify(`Removed ${serverName}`);
                loaded.reload();
              },
            })
          }
        />
      ),
    },
  ];
  const actions = (
    <>
      <Button icon="add" onClick={() => setAdding('ssh')}>
        Add known hosts
      </Button>
      <Button icon="add" onClick={() => setAdding('tls')}>
        Add a certificate
      </Button>
    </>
  );
  return (
    <>
      <SectionHeader title="Certificates and known hosts">{actions}</SectionHeader>
      <SearchableList
        loaded={loaded}
        what="certificates"
        name="certificates"
        columns={columns}
        keyOf={({ serverName, certType, certSubType }) => [serverName, certType, certSubType].join(' ')}
        textOf={({ serverName, certType, certSubType }) =>
          [serverName, NAMES[certType], certSubType].join(' ')
        }
        empty={
          <Empty icon="certificate" title="No certificates" actions={actions}>
            Servers with a certificate of a public authority need none.
          </Empty>
        }
      />
      {isAdding === 'tls' && <CertificateDialog add={add} onClose={() => setAdding(undefined)} />}
      {isAdding === 'ssh' && <KnownHostsDialog add={add} onClose={() => setAdding(undefined)} />}
      {removal && <RemovalDialog removal={removal} onClose={() => setRemoval(undefined)} />}
    </>
  );
}

interface AddProps {
  add: (items: RepositoryCertificate[]) => Promise<void>;
  onClose: () => void;
}

function CertificateDialog({ add, onClose }: AddProps) {
  const [serverName, setServerName] = useState('');
  const [certificate, setCertificate] = useState('');
  const problem = (): string | undefined => {
    if (serverName.trim() === '') return 'Enter the name of the server';
    return certificate.includes('-----BEGIN CERTIFICATE-----') ? undefined : 'Paste a certificate as PEM';
  };
  return (
    <FormDialog
      title="Add a certificate"
      action="Add"
      problem={problem()}
      onClose={onClose}
      onSubmit={() =>
        add([
          {
            serverName: serverName.trim(),
            certType: 'https',
            certSubType: '',
            certData: toBase64(certificate),
            certInfo: '',
          },
        ])
      }
    >
      <TextField
        label="Server"
        placeholder="git.example.com"
        value={serverName}
        data-autofocus
        onChange={setServerName}
      />
      <TextArea
        label="Certificates"
        hint="Of the server or of its authority. There may be several"
        rows={10}
        placeholder="-----BEGIN CERTIFICATE-----"
        value={certificate}
        onChange={setCertificate}
      />
    </FormDialog>
  );
}

function KnownHostsDialog({ add, onClose }: AddProps) {
  const [text, setText] = useState('');
  return (
    <FormDialog
      title="Add known hosts"
      action="Add"
      problem={text.trim() === '' ? 'Paste at least one entry' : undefined}
      onClose={onClose}
      onSubmit={async () => add(parseKnownHosts(text))}
    >
      <TextArea
        label="Entries"
        hint="One for each line, as in a known_hosts file or in the output of ssh-keyscan"
        rows={10}
        placeholder="git.example.com ssh-ed25519 AAAA…"
        value={text}
        data-autofocus
        onChange={setText}
      />
    </FormDialog>
  );
}
