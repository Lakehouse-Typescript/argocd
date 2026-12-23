/** `argocd login` */
import { ArgoError } from '../../errors.ts';
import type { Cli } from '../cli.ts';
import { contextCertificate } from '../client.ts';
import { LocalConfig, readLocalConfig, type ServerEntry, writeLocalConfig } from '../local-config.ts';
import { command } from '../parser/command.ts';
import { bool, int, text } from '../parser/flags.ts';
import { acceptTls, claimsOf, displayName, passwordLogin } from '../session.ts';
import type { LoginTokens } from '../sso.ts';

/** Flags of the login in a browser. */
export const DEFAULT_SSO_PORT = 8085;

/** `argocd login` */
export const loginCommand = command({
  use: 'login SERVER',
  short: 'Log in to Argo CD',
  long: `Log in to Argo CD

A client certificate given with --client-crt and --client-crt-key is recorded in the context, so that
subsequent commands reuse it without having to specify the flags again. The certificate is referenced
by path and read on every invocation, which means certificates rotated by an external tool are picked
up automatically.`,
  example: `# Login to Argo CD using a username and password
argocd login cd.argoproj.io

# Login to Argo CD using SSO
argocd login cd.argoproj.io --sso

# Login to an Argo CD instance behind a proxy requiring a client certificate
argocd login cd.argoproj.io --client-crt ~/certs/argocd.crt --client-crt-key ~/certs/argocd.key

# Configure direct access using Kubernetes API server
argocd login cd.argoproj.io --core`,
  flags: {
    name: text({ usage: 'Name to use for the context' }),
    username: text({ usage: 'The username of an account to authenticate' }),
    password: text({ usage: 'The password of an account to authenticate' }),
    sso: bool({ usage: 'Perform SSO login' }),
    'sso-port': int({ usage: 'Port to run local OAuth2 login application', default: DEFAULT_SSO_PORT }),
    callback: text({ usage: 'Scheme, Host and Port for the callback URL' }),
    'skip-test-tls': bool({
      usage:
        'Skip testing whether the server is configured with TLS (this can help when the command hangs for no apparent reason)',
    }),
    'sso-launch-browser': bool({
      usage: 'Automatically launch the system default browser when performing SSO login',
      default: true,
    }),
  },
  run: async (cli, args, flags) => {
    const { options } = cli;
    const isNamed = !options['port-forward'] && !options.core;
    if (args.length !== 1 && isNamed) cli.exitWithHelp();
    const server = options['port-forward'] ? 'port-forward' : options.core ? 'kubernetes' : (args[0] ?? '');
    const { isPlainText, isInsecure } =
      isNamed && !flags['skip-test-tls']
        ? await acceptTls(cli, server)
        : { isPlainText: options.plaintext, isInsecure: options.insecure };
    const config = readLocalConfig(options.config) ?? new LocalConfig();
    const entry: ServerEntry = {
      server,
      insecure: isInsecure,
      'grpc-web': options['grpc-web'],
      'grpc-web-root-path': options['grpc-web-root-path'],
      'plain-text': isPlainText,
      core: options.core,
      ...certificates(cli, config.server(server)),
    };
    await contextCertificate(cli, entry);
    const name = flags.name || contextName(entry);
    const tokens = options.core ? undefined : await login(cli, entry, flags);
    config.setServer(entry);
    config.setUser({ name, 'auth-token': tokens?.token ?? '', 'refresh-token': tokens?.refreshToken ?? '' });
    config.setContext({ name, server, user: name });
    config.currentContext = name;
    await writeLocalConfig(config, options.config);
    cli.printLine(`Context '${name}' updated`);
  },
});

/** The server and the path below which it is. */
function contextName({ server, 'grpc-web-root-path': rootPath }: ServerEntry): string {
  return rootPath === '' ? server : `${server}/${rootPath.replace(/^\/+|\/+$/g, '')}`;
}

/** The certificates of an earlier login, unless the command line has others. */
function certificates(cli: Cli, existing: ServerEntry | undefined): Partial<ServerEntry> {
  const { 'client-crt': cert, 'client-crt-key': key } = cli.options;
  const ca = existing?.['certificate-authority-data'] ?? '';
  if (cert !== '' && key !== '')
    // Absolute, because later commands may run in another directory.
    return {
      'certificate-authority-data': ca,
      'client-certificate': cli.path(cert),
      'client-certificate-key': cli.path(key),
    };
  if (cert !== '' || key !== '')
    throw new ArgoError(
      'INVALID_ARGUMENT',
      '--client-crt and --client-crt-key must always be specified together',
    );
  return {
    'certificate-authority-data': ca,
    'client-certificate': existing?.['client-certificate'] ?? '',
    'client-certificate-key': existing?.['client-certificate-key'] ?? '',
    'client-certificate-data': existing?.['client-certificate-data'] ?? '',
    'client-certificate-key-data': existing?.['client-certificate-key-data'] ?? '',
  };
}

interface LoginFlags {
  readonly username: string;
  readonly password: string;
  readonly sso: boolean;
  readonly callback: string;
  readonly 'sso-port': number;
  readonly 'sso-launch-browser': boolean;
}

async function login(cli: Cli, entry: ServerEntry, flags: LoginFlags): Promise<LoginTokens> {
  const client = await cli.connect({
    server: entry.server,
    isPlainText: entry['plain-text'] === true,
    isInsecure: entry.insecure === true,
    authToken: '',
    entry,
  });
  const tokens = flags.sso
    ? await browserLogin(cli, client, flags)
    : { token: await passwordLogin(cli, client, flags.username, flags.password), refreshToken: '' };
  cli.printLine(`'${displayName(claimsOf(tokens.token))}' logged in successfully`);
  return tokens;
}

/** Logs in at the provider of the server. */
export async function browserLogin(
  cli: Cli,
  client: Awaited<ReturnType<Cli['connect']>>,
  flags: Pick<LoginFlags, 'callback' | 'sso-port' | 'sso-launch-browser'>,
): Promise<LoginTokens> {
  const { ssoLogin } = await import('../sso.ts');
  return ssoLogin(cli, client, {
    callback: flags.callback,
    port: flags['sso-port'],
    opensBrowser: flags['sso-launch-browser'],
  });
}
