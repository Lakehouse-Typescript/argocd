/** The person who is logged in. */
import { useState } from 'preact/hooks';
import { navigate, notify, session } from '../browser.tsx';
import { useStore, useTitle } from '../hooks.tsx';
import { Button } from '../parts/controls.tsx';
import { Empty } from '../parts/feedback.tsx';
import { PasswordDialog } from './password.tsx';

export function UserView() {
  useTitle('Your account');
  const user = useStore(session)?.user;
  const [isOpen, setOpen] = useState(false);
  if (!user?.loggedIn)
    return (
      <Empty isPage icon="user" title="You are not logged in">
        This server asks nobody to log in, or it lets everybody look around.
      </Empty>
    );
  const { username = '', iss, groups = [] } = user;
  const isLocal = iss === 'argocd';
  return (
    <>
      <header class="view-header">
        <h1 tabIndex={-1}>Your account</h1>
        <div class="view-actions">
          {isLocal && <Button onClick={() => setOpen(true)}>Change your password</Button>}
        </div>
      </header>
      <section class="card" aria-label="Details">
        <dl class="facts">
          <dt>Name</dt>
          <dd>{username}</dd>
          <dt>Logged in with</dt>
          <dd>{isLocal ? 'an account of Argo CD' : iss}</dd>
          <dt>Groups</dt>
          <dd>
            {groups.length === 0 ? (
              <span class="muted">none</span>
            ) : (
              <ul>
                {groups.map((group) => (
                  <li key={group}>{group}</li>
                ))}
              </ul>
            )}
          </dd>
        </dl>
      </section>
      {isOpen && (
        <PasswordDialog
          name={username}
          isSelf
          onChanged={() => {
            // The server refuses all sessions that began before the change.
            notify('Changed your password. Log in again');
            navigate('login');
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
