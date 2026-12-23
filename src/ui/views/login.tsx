/** The login. */
import { useState } from 'preact/hooks';
import { errorMessage, isArgoError } from '../../errors.ts';
import type { SessionResponse, Settings } from '../../rpc/messages.ts';
import { api, base, hasSso, location, session, ssoUrl } from '../browser.tsx';
import { useAction, useStore, useTitle } from '../hooks.tsx';
import { returnPath } from '../lib/routes.ts';
import { Button } from '../parts/controls.tsx';
import { Notice } from '../parts/feedback.tsx';
import { TextField } from '../parts/form.tsx';

function providerName({ dexConfig, oidcConfig }: Settings): string | undefined {
  if (oidcConfig) return oidcConfig.name;
  const { connectors = [], dexAuthConnectorID } = dexConfig ?? {};
  const forced = connectors.find(({ id }) => id !== undefined && id === dexAuthConnectorID);
  return forced?.name ?? (connectors.length === 1 ? connectors[0]?.name : undefined);
}

/** Asks for a name and a password, or leads to the identity provider. */
export function LoginView() {
  useTitle('Log in');
  const settings = useStore(session, (value) => value?.settings) ?? {};
  const { search } = useStore(location);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [wasSent, setSent] = useState(false);
  const { isRunning, error, run } = useAction();
  const target = returnPath(search.get('return_url'), window.location.origin, base);
  const provider = providerName(settings);
  const submit = (): void => {
    setSent(true);
    if (username === '' || password === '') return;
    run(async () => {
      await api.post<SessionResponse>('/v1/session', { username, password });
      // A fresh page forgets what another person has seen in this one, and loads the settings that only people who are
      // logged in get.
      window.location.replace(base + target);
      await new Promise(() => undefined);
    });
  };
  return (
    <div class="login">
      <img src={`${base}icon.svg`} width={44} height={44} alt="" />
      <h1 tabIndex={-1}>Log in to Argo CD</h1>
      {search.get('has_sso_error') === 'true' && (
        <Notice severity="error" title="The identity provider did not log you in" />
      )}
      {hasSso(settings) && (
        <a
          class="button button-primary button-wide"
          href={ssoUrl(new URL(base + target, window.location.origin).href)}
        >
          {settings.uiLoginButtonText ||
            (provider ? `Continue with ${provider}` : 'Continue with single sign-on')}
        </a>
      )}
      {!settings.userLoginsDisabled && (
        <form
          class="stack"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {hasSso(settings) && <p class="login-or">or with a local account</p>}
          <TextField
            label="User name"
            name="username"
            autocomplete="username"
            autocapitalize="none"
            value={username}
            onChange={setUsername}
            error={wasSent && username === '' ? 'Enter your user name' : undefined}
          />
          <TextField
            label="Password"
            name="password"
            type="password"
            autocomplete="current-password"
            value={password}
            onChange={setPassword}
            error={wasSent && password === '' ? 'Enter your password' : undefined}
          />
          {error !== undefined && (
            <Notice severity="error" title="You are not logged in">
              {isArgoError(error, 'UNAUTHENTICATED')
                ? 'The user name or the password is wrong.'
                : errorMessage(error)}
            </Notice>
          )}
          <Button type="submit" look="primary" class="button-wide" isBusy={isRunning}>
            Log in
          </Button>
        </form>
      )}
      {settings.userLoginsDisabled && !hasSso(settings) && (
        <Notice severity="warning" title="Nobody can log in here">
          Local accounts are turned off and there is no identity provider. Ask an administrator.
        </Notice>
      )}
    </div>
  );
}
