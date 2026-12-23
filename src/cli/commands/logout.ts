/** `argocd logout` */
import { TOKEN_COOKIE } from '../../auth/index.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import type { Cli } from '../cli.ts';
import { createSender } from '../http.ts';
import { type LocalConfig, readLocalConfig, writeLocalConfig } from '../local-config.ts';
import { command } from '../parser/command.ts';
import { type AcceptedTls, acceptTls } from '../session.ts';

/** `argocd logout` */
export const logoutCommand = command({
  use: 'logout CONTEXT',
  short: 'Log out from Argo CD',
  long: 'Log out from Argo CD',
  example: `# Logout from the active Argo CD context
# This can be helpful for security reasons or when you want to switch between different Argo CD contexts or accounts.
argocd logout CONTEXT

# Logout from a specific context named 'cd.argoproj.io'
argocd logout cd.argoproj.io
`,
  flags: {},
  run: async (cli, [name]) => {
    if (name === undefined) return cli.exitWithHelp();
    const config = readLocalConfig(cli.options.config) ?? cli.fatal('Nothing to logout from');
    if (!(await cli.confirm(`Are you sure you want to log out from '${name}'?`))) {
      cli.log.info(`Logout from '${name}' cancelled`);
      return;
    }
    await revokeToken(cli, config, name);
    if (!config.removeToken(name)) cli.fatal(`Context ${name} does not exist`);
    await writeLocalConfig(config, cli.options.config);
    cli.printLine(`Logged out from '${name}'`);
  },
});

async function tlsOf(cli: Cli, name: string): Promise<AcceptedTls> {
  try {
    return await acceptTls(cli, name);
  } catch (error) {
    if (error instanceof ArgoError && error.code === 'UNAVAILABLE') {
      cli.log.warn(`failed to check the TLS config settings for the server : ${error.message}.`);
      return { isPlainText: true, isInsecure: cli.options.insecure };
    }
    throw error;
  }
}

/** Tells the server that the token must not be used anymore. The logout goes on when that fails. */
async function revokeToken(cli: Cli, config: LocalConfig, name: string): Promise<void> {
  const { isPlainText, isInsecure } = await tlsOf(cli, name);
  const failed = (reason: string): void => cli.log.warn(`failed to invalidate token on server: ${reason}.`);
  const token = config.users.find((user) => user.name === name)?.['auth-token'] ?? '';
  if (token === '') return failed('error getting token from local context file');
  try {
    const send = createSender(cli, { isInsecure });
    const { status } = await send({
      method: 'POST',
      url: `${isPlainText ? 'http' : 'https'}://${name}/auth/logout`,
      headers: { Cookie: `${TOKEN_COOKIE}=${token}` },
    });
    // The server sends browsers on to another page.
    if (status === 200 || status === 303) cli.log.info('token successfully invalidated on server');
    else cli.log.warn(`server returned unexpected status code ${status} during logout`);
  } catch (error) {
    failed(errorMessage(error));
  }
}
