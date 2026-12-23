/** Changes the password of a local account. */
import { useState } from 'preact/hooks';
import { api, settings } from '../browser.tsx';
import { TextField } from '../parts/form.tsx';
import { FormDialog } from './settings/parts.tsx';

export function PasswordDialog({
  name,
  isSelf,
  onChanged,
  onClose,
}: {
  name: string;
  isSelf: boolean;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const pattern = settings().passwordPattern;
  const problem = (): string | undefined => {
    if (current === '') return 'Enter your current password';
    if (next === '') return 'Enter the new password';
    return next === again ? undefined : 'The two new passwords differ';
  };
  return (
    <FormDialog
      title={isSelf ? 'Change your password' : `Change the password of ${name}`}
      action="Change"
      size="small"
      problem={problem()}
      onClose={onClose}
      onSubmit={async () => {
        await api.put('/v1/account/password', { name, currentPassword: current, newPassword: next });
        onChanged();
      }}
    >
      <TextField
        label="Your current password"
        type="password"
        autocomplete="current-password"
        value={current}
        data-autofocus
        onChange={setCurrent}
      />
      <TextField
        label="New password"
        hint={pattern && `Has to fit ${pattern}`}
        type="password"
        autocomplete="new-password"
        value={next}
        onChange={setNext}
      />
      <TextField
        label="New password again"
        type="password"
        autocomplete="new-password"
        value={again}
        onChange={setAgain}
      />
    </FormDialog>
  );
}
