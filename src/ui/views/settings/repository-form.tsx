/** Adds and changes a repository, or credentials that many repositories share. */
import { useState } from 'preact/hooks';
import { useProjectNames } from '../../data.tsx';
import {
  AUTH_METHODS,
  type AuthMethod,
  isSsh,
  methodsFor,
  type RepositoryDraft,
  repositoryProblem,
} from '../../lib/repositories.ts';
import { Choice } from '../../parts/controls.tsx';
import { Notice } from '../../parts/feedback.tsx';
import { CheckField, FieldGroup, SelectField, TextArea, TextField } from '../../parts/form.tsx';
import { FormDialog } from './parts.tsx';

type SetDraft = (changes: Partial<RepositoryDraft>) => void;

export function RepositoryDialog({
  isTemplate,
  draft: edited,
  method: firstMethod,
  onSave,
  onClose,
}: {
  isTemplate: boolean;
  /** What exists. Its secrets are not known. */
  draft: RepositoryDraft | undefined;
  method: AuthMethod;
  onSave: (draft: RepositoryDraft, method: AuthMethod) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<RepositoryDraft>(edited ?? { url: '', type: 'git' });
  const [chosen, setMethod] = useState<AuthMethod>(firstMethod);
  const set: SetDraft = (changes) => setDraft({ ...draft, ...changes });
  const projects = useProjectNames();
  const { type = 'git', url } = draft;
  const methods = methodsFor(type, url);
  // The address decides what is possible, and it changes while it is typed.
  const method = methods.includes(chosen) ? chosen : isSsh(url) ? 'ssh' : 'none';
  const what = isTemplate ? 'credentials' : 'repository';
  return (
    <FormDialog
      title={edited ? `Edit the ${what}` : `Add ${isTemplate ? 'credentials' : 'a repository'}`}
      action={edited ? 'Save' : isTemplate ? 'Add' : 'Connect'}
      problem={repositoryProblem(draft, method)}
      onClose={onClose}
      onSubmit={() => onSave(draft, method)}
    >
      {edited && (
        <Notice severity="info">
          The server keeps its secrets to itself. Enter them again, because saving replaces them.
        </Notice>
      )}
      <Choice<'git' | 'helm' | 'oci'>
        label="Type"
        value={type === 'helm' || type === 'oci' ? type : 'git'}
        options={[
          { value: 'git', label: 'Git' },
          { value: 'helm', label: 'Helm' },
          { value: 'oci', label: 'OCI' },
        ]}
        onChange={(value) => set({ type: value })}
      />
      {edited ? (
        <p class="long-text">
          <strong>{url}</strong>
        </p>
      ) : (
        <TextField
          label={isTemplate ? 'Addresses that start with' : 'Address'}
          placeholder={PLACES[type] ?? ''}
          value={url}
          data-autofocus
          onChange={(value) => set({ url: value })}
        />
      )}
      {!isTemplate && (
        <div class="field-row">
          <TextField
            label="Name"
            hint={type === 'helm' ? undefined : 'Optional'}
            value={draft.name ?? ''}
            onChange={(name) => set({ name })}
          />
          <TextField
            label="Project"
            hint="Optional. Only its applications can use the credentials"
            suggestions={projects}
            value={draft.project ?? ''}
            onChange={(project) => set({ project })}
          />
        </div>
      )}
      {type === 'helm' && (
        <CheckField
          label="The charts are in an OCI registry"
          checked={draft.enableOCI ?? false}
          onChange={(enableOCI) => set({ enableOCI })}
        />
      )}
      <SelectField
        label="Argo CD logs in with"
        value={method}
        options={AUTH_METHODS.filter(({ value }) => methods.includes(value))}
        onChange={(value) => setMethod(methods.find((item) => item === value) ?? 'none')}
      />
      <Secrets draft={draft} method={method} set={set} />
      <details class="more">
        <summary>Connection</summary>
        <Connection draft={draft} isTemplate={isTemplate} set={set} />
      </details>
    </FormDialog>
  );
}

const PLACES: Readonly<Record<string, string>> = {
  git: 'https://git.example.com/team/app.git or git@git.example.com:team/app.git',
  helm: 'https://charts.example.com',
  oci: 'oci://registry.example.com/team/app',
};

function Secrets({ draft, method, set }: { draft: RepositoryDraft; method: AuthMethod; set: SetDraft }) {
  switch (method) {
    case 'none':
    case 'azure-workload':
      return null;
    case 'password':
      return (
        <>
          <div class="field-row">
            <TextField
              label="User name"
              value={draft.username ?? ''}
              onChange={(username) => set({ username })}
            />
            <Secret
              label="Password or token"
              value={draft.password}
              onChange={(password) => set({ password })}
            />
          </div>
          <CheckField
            label="Send them with the first request"
            hint="For servers that do not ask for a password"
            checked={draft.forceHttpBasicAuth ?? false}
            onChange={(forceHttpBasicAuth) => set({ forceHttpBasicAuth })}
          />
        </>
      );
    case 'token':
      return (
        <Secret label="Token" value={draft.bearerToken} onChange={(bearerToken) => set({ bearerToken })} />
      );
    case 'ssh':
      return (
        <TextArea
          label="Private key"
          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
          value={draft.sshPrivateKey ?? ''}
          onChange={(sshPrivateKey) => set({ sshPrivateKey })}
        />
      );
    case 'google':
      return (
        <TextArea
          label="Key of the service account (JSON)"
          value={draft.gcpServiceAccountKey ?? ''}
          onChange={(gcpServiceAccountKey) => set({ gcpServiceAccountKey })}
        />
      );
    case 'github':
      return <GitHubApp draft={draft} set={set} />;
    case 'azure':
      return (
        <>
          <TextField
            label="Client ID"
            value={draft.azureServicePrincipalClientId ?? ''}
            onChange={(azureServicePrincipalClientId) => set({ azureServicePrincipalClientId })}
          />
          <Secret
            label="Client secret"
            value={draft.azureServicePrincipalClientSecret}
            onChange={(azureServicePrincipalClientSecret) => set({ azureServicePrincipalClientSecret })}
          />
          <TextField
            label="Tenant ID"
            value={draft.azureServicePrincipalTenantId ?? ''}
            onChange={(azureServicePrincipalTenantId) => set({ azureServicePrincipalTenantId })}
          />
          <TextField
            label="Address of the directory"
            placeholder="https://login.microsoftonline.com"
            value={draft.azureActiveDirectoryEndpoint ?? ''}
            onChange={(azureActiveDirectoryEndpoint) => set({ azureActiveDirectoryEndpoint })}
          />
        </>
      );
  }
}

const Secret = ({
  label,
  value = '',
  onChange,
}: {
  label: string;
  value: string | undefined;
  onChange: (value: string) => void;
}) => (
  <TextField label={label} type="password" autocomplete="new-password" value={value} onChange={onChange} />
);

const numberText = (value: number | undefined): string => (value ? String(value) : '');
const toNumber = (text: string): number => Number(text.replace(/\D/g, ''));

const GitHubApp = ({ draft, set }: { draft: RepositoryDraft; set: SetDraft }) => (
  <>
    <div class="field-row">
      <TextField
        label="ID of the app"
        value={numberText(draft.githubAppID)}
        onChange={(value) => set({ githubAppID: toNumber(value) })}
      />
      <TextField
        label="ID of the installation"
        value={numberText(draft.githubAppInstallationID)}
        onChange={(value) => set({ githubAppInstallationID: toNumber(value) })}
      />
    </div>
    <TextArea
      label="Private key"
      placeholder="-----BEGIN RSA PRIVATE KEY-----"
      value={draft.githubAppPrivateKey ?? ''}
      onChange={(githubAppPrivateKey) => set({ githubAppPrivateKey })}
    />
    <TextField
      label="Address of the API"
      hint="Only for servers of your own"
      placeholder="https://github.example.com/api/v3"
      value={draft.githubAppEnterpriseBaseUrl ?? ''}
      onChange={(githubAppEnterpriseBaseUrl) => set({ githubAppEnterpriseBaseUrl })}
    />
  </>
);

function Connection({
  draft,
  isTemplate,
  set,
}: {
  draft: RepositoryDraft;
  isTemplate: boolean;
  set: SetDraft;
}) {
  const { type = 'git', url, enableOCI = false } = draft;
  const usesSsh = type === 'git' && isSsh(url);
  return (
    <div class="stack">
      {!isTemplate && (
        <CheckField
          label={
            usesSsh ? 'Do not check the key of the server' : 'Do not check the certificate of the server'
          }
          hint="Anybody on the way can then change what is deployed"
          checked={draft.insecure ?? false}
          onChange={(insecure) => set({ insecure })}
        />
      )}
      {(type === 'oci' || enableOCI) && (
        <CheckField
          label="Use HTTP without encryption"
          checked={draft.insecureOCIForceHttp ?? false}
          onChange={(insecureOCIForceHttp) => set({ insecureOCIForceHttp })}
        />
      )}
      {!isTemplate && type === 'git' && (
        <>
          <CheckField
            label="Load large files (LFS)"
            checked={draft.enableLfs ?? false}
            onChange={(enableLfs) => set({ enableLfs })}
          />
          <TextField
            label="Commits to load"
            hint="Fewer make large repositories faster. Empty loads all"
            type="number"
            value={numberText(draft.depth)}
            onChange={(value) => set({ depth: toNumber(value) })}
          />
        </>
      )}
      <div class="field-row">
        <TextField
          label="Proxy"
          placeholder="http://proxy.example.com:3128"
          value={draft.proxy ?? ''}
          onChange={(proxy) => set({ proxy })}
        />
        <TextField
          label="No proxy for"
          placeholder="*.example.com"
          value={draft.noProxy ?? ''}
          onChange={(noProxy) => set({ noProxy })}
        />
      </div>
      {!usesSsh && (
        <FieldGroup title="Client certificate">
          <TextArea
            label="Certificate"
            rows={3}
            placeholder="-----BEGIN CERTIFICATE-----"
            value={draft.tlsClientCertData ?? ''}
            onChange={(tlsClientCertData) => set({ tlsClientCertData })}
          />
          <TextArea
            label="Key"
            rows={3}
            placeholder="-----BEGIN PRIVATE KEY-----"
            value={draft.tlsClientCertKey ?? ''}
            onChange={(tlsClientCertKey) => set({ tlsClientCertKey })}
          />
        </FieldGroup>
      )}
    </div>
  );
}
