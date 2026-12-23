/** `argocd relogin` */
import { stringClaim } from '../../auth/index.ts';
import type { Cli } from '../cli.ts';
import { type LocalConfig, readLocalConfig, writeLocalConfig } from '../local-config.ts';
import { command } from '../parser/command.ts';
import { bool, int, text } from '../parser/flags.ts';
import { claimsOf, displayName, isLocalUser, passwordLogin, usernameOf } from '../session.ts';
import { browserLogin, DEFAULT_SSO_PORT } from './login.ts';

/** `argocd relogin` */
export const reloginCommand = command({
  use: 'relogin',
  short: 'Refresh an expired authenticate token',
  long: 'Refresh an expired authenticate token',
  example: `
# Reinitiates the login with previous contexts
argocd relogin

# Reinitiates the login with password
argocd relogin --password YOUR_PASSWORD

# Configure direct access using Kubernetes API server
argocd login cd.argoproj.io --core

# If user logged in with - "argocd login cd.argoproj.io" with sso login
# The command - "argocd relogin" will Reinitiates SSO login and updates the server context`,
  flags: {
    password: text({ usage: 'The password of an account to authenticate' }),
    'sso-port': int({ usage: 'Port to run local OAuth2 login application', default: DEFAULT_SSO_PORT }),
    callback: text({ usage: 'Host and Port for the callback URL' }),
    'sso-launch-browser': bool({
      usage: 'Automatically launch the default browser when performing SSO login',
      default: true,
    }),
  },
  run: async (cli, args, flags) => {
    if (args.length > 0) cli.exitWithHelp();
    const config = loggedInConfig(cli);
    const { name, server, user } = config.resolve(cli.options['argocd-context']);
    const claims = claimsOf(user['auth-token'] ?? '');
    const client = await cli.connect({
      server: server.server,
      isPlainText: server['plain-text'] === true,
      isInsecure: server.insecure === true,
      authToken: '',
      // The certificates still count, but not the other settings.
      entry: { ...server, 'grpc-web': false, 'grpc-web-root-path': '' },
    });
    let token: string;
    let refreshToken = '';
    if (isLocalUser(claims)) {
      cli.printLine(`Relogging in as '${displayName(claims)}'`);
      token = await passwordLogin(cli, client, usernameOf(stringClaim(claims, 'sub')), flags.password);
    } else {
      cli.printLine('Reinitiating SSO login');
      ({ token, refreshToken } = await browserLogin(cli, client, flags));
    }
    config.setUser({ name, 'auth-token': token, 'refresh-token': refreshToken });
    await writeLocalConfig(config, cli.options.config);
    cli.printLine(`Context '${name}' updated`);
  },
});

const loggedInConfig = (cli: Cli): LocalConfig =>
  readLocalConfig(cli.options.config) ?? cli.fatal('No context found. Login using `argocd login`');
