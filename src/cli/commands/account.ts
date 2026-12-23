/** `argocd account`: users, their passwords and tokens. */
import { hashPassword, stringClaim, userIdentifier } from '../../auth/index.ts';
import { errorMessage } from '../../errors.ts';
import { RFC3339 } from '../../gotemplate/time.ts';
import type { messages } from '../../rpc/index.ts';
import type { Cli } from '../cli.ts';
import type { ApiClient } from '../client.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { readLocalConfig, writeLocalConfig } from '../local-config.ts';
import { field, printResource, printResources, typedJson, unknownFormat } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { text } from '../parser/flags.ts';
import { claimsOf, isCurrent, isLocalUser, passwordLogin, usernameOf } from '../session.ts';
import { localTime, parseSeconds } from '../time.ts';

const service = (client: ApiClient) => client.service('account.AccountService');

const currentUser = (cli: Cli, client: ApiClient): Promise<messages.GetUserInfoResponse> =>
  client.service('session.SessionService').getUserInfo({}, { signal: cli.signal });

const bcryptCommand = command({
  use: 'bcrypt',
  short: 'Generate bcrypt hash for any password',
  example: `# Generate bcrypt hash for any password 
argocd account bcrypt --password YOUR_PASSWORD

# Prompt for password input
argocd account bcrypt

# Read password from stdin
echo -e "password" | argocd account bcrypt`,
  flags: {
    password: text({ usage: 'Password for which bcrypt hash is generated' }),
  },
  run: async (cli, _args, flags) => {
    const password = flags.password || (await cli.prompt.password());
    try {
      cli.print(await hashPassword(password));
    } catch (error) {
      cli.fatal(`Failed to generate bcrypt hash: ${errorMessage(error)}`);
    }
  },
});

const updatePasswordCommand = command({
  use: 'update-password',
  short: "Update an account's password",
  long: `
This command can be used to update the password of the currently logged on
user, or an arbitrary local user account when the currently logged on user
has appropriate RBAC permissions to change other accounts.
`,
  example: `
	# Update the current user's password
	argocd account update-password

	# Update the password for user foobar
	argocd account update-password --account foobar
`,
  flags: {
    account: text({ usage: 'An account name that should be updated. Defaults to current user account' }),
    'current-password': text({ usage: 'Password of the currently logged on user' }),
    'new-password': text({ usage: 'New password you want to update to' }),
  },
  run: async (cli, args, flags) => {
    if (args.length > 0) cli.exitWithHelp();
    const client = await cli.connect();
    const user = await currentUser(cli, client);
    const { username = '' } = user;
    const isLocal = user.iss === 'argocd';
    const currentPassword =
      flags['current-password'] ||
      (isLocal
        ? await cli.prompt.hidden(`*** Enter password of currently logged in user (${username}): `)
        : '');
    const name = flags.account || username;
    const newPassword = flags['new-password'] || (await newPasswordFor(cli, name));
    await service(client).updatePassword({ name, currentPassword, newPassword }, { signal: cli.signal });
    cli.printLine('Password updated');
    if (name === username) await loginAgain(cli, client, newPassword);
  },
});

async function newPasswordFor(cli: Cli, name: string): Promise<string> {
  for (;;) {
    const password = await cli.prompt.hidden(`*** Enter new password for user ${name}: `);
    const repeated = await cli.prompt.hidden(`*** Confirm new password for user ${name}: `);
    if (password === repeated) return password;
    cli.log.error('Passwords do not match');
  }
}

/** The change of the password has ended the session. */
async function loginAgain(cli: Cli, client: ApiClient, password: string): Promise<void> {
  const config = readLocalConfig(cli.options.config) ?? cli.fatal('no local configuration found', 20);
  const { user } = config.resolve(cli.options['argocd-context']);
  const username = usernameOf(stringClaim(claimsOf(user['auth-token'] ?? ''), 'sub'));
  const token = await passwordLogin(cli, client, username, password);
  config.setUser({ name: config.currentContext, 'auth-token': token });
  await writeLocalConfig(config, cli.options.config);
  cli.printLine(`Context '${config.currentContext}' updated`);
}

const userInfoCommand = command({
  use: 'get-user-info',
  aliases: ['whoami'],
  short: 'Get user info',
  example: `  # Get User information for the currently logged-in user (see 'argocd login')
  argocd account get-user-info
  
  # Get User information in yaml format
  argocd account get-user-info -o yaml`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: yaml, json' }),
  },
  run: async (cli, args, { output }) => {
    if (args.length > 0) cli.exitWithHelp();
    const user = await currentUser(cli, await cli.connect());
    if (output === 'json' || output === 'yaml') {
      printResource(cli, typedJson('session.GetUserInfoResponse', user), output);
      if (output === 'yaml') cli.printLine();
    } else if (output === '') {
      cli.printLine(`Logged In: ${user.loggedIn ?? false}`);
      if (user.loggedIn !== true) return;
      cli.printLine(`Username: ${user.username ?? ''}`);
      cli.printLine(`Issuer: ${user.iss ?? ''}`);
      cli.printLine(`Groups: ${(user.groups ?? []).join(',')}`);
    } else cli.fatal(`Unknown output format: ${output}`);
  },
});

const canICommand = command({
  use: 'can-i ACTION RESOURCE SUBRESOURCE',
  short: 'Can I',
  example: `
# Can I sync any app?
argocd account can-i sync applications '*'

# Can I update a project?
argocd account can-i update projects 'default'

# Can I create a cluster?
argocd account can-i create clusters '*'

Actions: [get create update delete sync rollback override action invoke]
Resources: [clusters projects applications applicationsets repositories write-repositories certificates accounts gpgkeys logs exec extensions]
`,
  flags: {},
  run: async (cli, args) => {
    const [action, resource, subresource] = args;
    if (args.length !== 3 || action === undefined || resource === undefined || subresource === undefined)
      return cli.exitWithHelp();
    const client = await cli.connect();
    const answer = await service(client).canI({ action, resource, subresource }, { signal: cli.signal });
    cli.printLine(answer.value);
  },
});

const listCommand = command({
  use: 'list',
  short: 'List accounts',
  example: 'argocd account list',
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, _args, { output }) => {
    const client = await cli.connect();
    const { items = [] } = await service(client).listAccounts({}, { signal: cli.signal });
    if (output === 'json' || output === 'yaml') printResources(cli, items.map(accountJson), output);
    else if (output === 'name') for (const { name = '' } of items) cli.printLine(name);
    else if (output === 'wide' || output === '')
      cli.printTable([
        'NAME\tENABLED\tCAPABILITIES',
        ...items.map(
          ({ name = '', enabled = false, capabilities = [] }) =>
            `${name}\t${enabled}\t${capabilities.join(', ')}`,
        ),
      ]);
    else throw unknownFormat(output);
  },
});

const accountJson = (account: messages.Account) => typedJson('account.Account', account);

const getCommand = command({
  use: 'get',
  short: 'Get account details',
  example: `# Get the currently logged in account details
argocd account get

# Get details for an account by name
argocd account get --account <account-name>`,
  flags: {
    account: text({ short: 'a', usage: 'Account name. Defaults to the current account.' }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, _args, { output, account: name }) => {
    const client = await cli.connect();
    const wanted = name || (await currentUser(cli, client)).username || '';
    const account = await service(client).getAccount({ name: wanted }, { signal: cli.signal });
    if (output === 'json' || output === 'yaml') printResource(cli, accountJson(account), output);
    else if (output === 'name') cli.printLine(account.name);
    else if (output === 'wide' || output === '') printDetails(cli, account);
    else throw unknownFormat(output);
  },
});

function printDetails(cli: Cli, account: messages.Account): void {
  const { name = '', enabled = false, capabilities = [], tokens = [] } = account;
  cli.printLine(field('Name:', name));
  cli.printLine(field('Enabled:', String(enabled)));
  cli.printLine(field('Capabilities:', capabilities.join(', ')));
  cli.printLine('\nTokens:');
  if (tokens.length === 0) {
    cli.printLine('NONE');
    return;
  }
  const format = (seconds: number): string => localTime(new Date(seconds * 1000), cli.env).format(RFC3339);
  const rows = tokens.map(({ id = '', issuedAt = 0, expiresAt = 0 }) => {
    const end = Number(expiresAt);
    const isExpired = end * 1000 < Date.now();
    return `${id}\t${format(Number(issuedAt))}\t${end > 0 ? `${format(end)}${isExpired ? ' (expired)' : ''}` : 'never'}`;
  });
  cli.printTable(['ID\tISSUED AT\tEXPIRING AT', ...rows]);
}

const generateTokenCommand = command({
  use: 'generate-token',
  short: 'Generate account token',
  example: `# Generate token for the currently logged in account
argocd account generate-token

# Generate token for the account with the specified name
argocd account generate-token --account <account-name>`,
  flags: {
    account: text({ short: 'a', usage: 'Account name. Defaults to the current account.' }),
    'expires-in': text({
      short: 'e',
      usage: 'Duration before the token will expire. (Default: No expiration)',
      default: '0s',
    }),
    id: text({ usage: 'Optional token id. Fall back to uuid if not value specified.' }),
  },
  run: async (cli, _args, flags) => {
    const client = await cli.connect();
    const name = flags.account || (await currentUser(cli, client)).username || '';
    const expiresIn = parseSeconds(flags['expires-in']);
    const { token = '' } = await service(client).createToken(
      { name, expiresIn, id: flags.id },
      { signal: cli.signal },
    );
    cli.printLine(token);
  },
});

const deleteTokenCommand = command({
  use: 'delete-token',
  short: 'Deletes account token',
  example: `# Delete token of the currently logged in account
argocd account delete-token ID

# Delete token of the account with the specified name
argocd account delete-token --account <account-name> ID`,
  flags: {
    account: text({ short: 'a', usage: 'Account name. Defaults to the current account.' }),
  },
  run: async (cli, args, flags) => {
    const [id] = args;
    if (args.length !== 1 || id === undefined) return cli.exitWithHelp();
    const client = await cli.connect();
    const name = flags.account || (await currentUser(cli, client)).username || '';
    if (await cli.confirm(`Are you sure you want to delete '${id}' token? [y/n]`))
      await service(client).deleteToken({ name, id }, { signal: cli.signal });
    else cli.printLine(`The command to delete '${id}' was cancelled.`);
  },
});

const sessionTokenCommand = command({
  use: 'session-token',
  short: 'Display current session token',
  long: `Display the current session token for authentication.

Automatically refreshes expired tokens using refresh token (SSO users).
For local users: Shows current token (manual relogin needed if expired)`,
  example: `# Display current session token (automatically refreshes if needed)
argocd account session-token

# Show detailed token information
argocd account session-token -o json

# Use in scripts
export ARGOCD_AUTH_TOKEN=$(argocd account session-token)
curl -H "Authorization: Bearer $ARGOCD_AUTH_TOKEN" $ARGOCD_SERVER/api/v1/applications`,
  flags: {
    output: text({ short: 'o', usage: 'Output format (json)' }),
  },
  run: async (cli, _args, { output }) => {
    await connectForToken(cli);
    // The connection has renewed the token if that was needed.
    const config =
      readLocalConfig(cli.options.config) ??
      cli.fatal("No configuration found. Please login first with 'argocd login'");
    const { user } = config.resolve(cli.options['argocd-context']);
    const token = user['auth-token'] ?? '';
    if (token === '') cli.fatal("No authentication token found. Please login first with 'argocd login'");
    const claims = validClaims(cli, token);
    if (output !== 'json') {
      cli.printLine(token);
      return;
    }
    const time = (name: string): string | undefined => {
      const seconds = Number(claims[name] ?? Number.NaN);
      if (Number.isNaN(seconds)) return undefined;
      return localTime(new Date(Math.trunc(seconds) * 1000), cli.env).format(RFC3339);
    };
    const [issued, expires] = [time('iat'), time('exp')];
    const info = {
      type: isLocalUser(claims) ? 'local' : 'sso',
      issuer: stringClaim(claims, 'iss'),
      username: usernameOf(userIdentifier(claims)),
      token,
      has_refresh_token: (user['refresh-token'] ?? '') !== '',
      issued_at: issued,
      expires_at: expires,
    };
    printResource(cli, info, output);
  },
});

async function connectForToken(cli: Cli): Promise<void> {
  try {
    // Reports an unknown context without the words of the connection.
    readLocalConfig(cli.options.config)?.resolve(cli.options['argocd-context']);
    await cli.connect();
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes('invalid_grant') && message.includes('Invalid refresh_token'))
      cli.fatal("Refresh token is invalid or expired. Please run 'argocd relogin' to re-authenticate");
    cli.fatal(message);
  }
}

function validClaims(cli: Cli, token: string): ReturnType<typeof claimsOf> {
  let claims: ReturnType<typeof claimsOf>;
  try {
    claims = claimsOf(token);
  } catch {
    return cli.fatal("Invalid token format. Please run 'argocd relogin'");
  }
  if (!isCurrent(claims)) cli.fatal("Token is invalid or expired. Please run 'argocd relogin'");
  return claims;
}

/** `argocd account` */
export const accountCommand = group({
  use: 'account',
  short: 'Manage account settings',
  example: `  # List accounts
  argocd account list
  
  # Update the current user's password
  argocd account update-password
  
  # Can I sync any app?
  argocd account can-i sync applications '*'
  
  # Get User information
  argocd account get-user-info`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [
    updatePasswordCommand,
    userInfoCommand,
    canICommand,
    listCommand,
    generateTokenCommand,
    getCommand,
    deleteTokenCommand,
    sessionTokenCommand,
    bcryptCommand,
  ],
});
