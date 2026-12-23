/** Deletes an application, with or without what it has created. */
import { useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { api, navigate, notify } from '../browser.tsx';
import { path } from '../lib/request.ts';
import { ConfirmDialog, Notice } from '../parts/feedback.tsx';
import { SelectField } from '../parts/form.tsx';

const FINALIZER = 'resources-finalizer.argocd.argoproj.io';

const HOW = [
  { value: 'foreground', label: 'Delete them first (foreground)' },
  { value: 'background', label: 'Delete them afterwards (background)' },
  { value: 'keep', label: 'Keep them in the cluster (non-cascading)' },
] as const;

export function DeleteApplicationDialog({
  application,
  onClose,
}: {
  application: Application;
  onClose: () => void;
}) {
  const { name = '', namespace, finalizers = [] } = application.metadata;
  const [how, setHow] = useState<string>('foreground');
  const count = application.status?.resources?.length ?? 0;
  const owner = application.metadata.ownerReferences?.find(({ kind }) => kind === 'ApplicationSet');
  const remove = async (): Promise<void> => {
    await api.delete(path`/v1/applications/${name}`, {
      query: {
        appNamespace: namespace,
        cascade: how !== 'keep',
        propagationPolicy: how === 'keep' ? '' : how,
      },
    });
    notify(`Deleting ${name}`);
    navigate('applications');
  };
  return (
    <ConfirmDialog
      title={`Delete ${name}`}
      action={how === 'keep' ? 'Delete the application only' : 'Delete everything'}
      typed={name}
      onConfirm={remove}
      onClose={onClose}
    >
      {owner && (
        <Notice severity="warning">
          The ApplicationSet {owner.name} made this application and will make it again.
        </Notice>
      )}
      <SelectField
        label={`What happens to its ${count} ${count === 1 ? 'resource' : 'resources'}`}
        value={how}
        options={HOW}
        onChange={setHow}
      />
      {how === 'keep' && finalizers.some((finalizer) => finalizer.startsWith(FINALIZER)) && (
        <p class="field-hint">The finalizer that deletes the resources is taken off first.</p>
      )}
    </ConfirmDialog>
  );
}
