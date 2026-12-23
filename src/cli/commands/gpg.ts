/** `argocd gpg`: public keys that Argo CD checks signatures with. */
import { ArgoError } from '../../errors.ts';
import type { ApiClient } from '../client.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { printResource, printResources, typedJson, unknownFormat } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { text } from '../parser/flags.ts';

const keyService = (client: ApiClient) => client.service('gpgkey.GPGKeyService');

const listCommand = command({
  use: 'list',
  short: 'List configured GPG public keys',
  example: `  # List all configured GPG public keys in wide format (default).
  argocd gpg list
  
  # List all configured GPG public keys in JSON format.
  argocd gpg list -o json
  
  # List all configured GPG public keys in YAML format.
  argocd gpg list -o yaml`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
  },
  run: async (cli, _args, { output }) => {
    const service = keyService(await cli.connect());
    const { items } = await service.list({}, { signal: cli.signal });
    const keys = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        keys.map((key) => typedJson('v1alpha1.GnuPGPublicKey', key)),
        output,
      );
    else if (output === 'wide' || output === '')
      cli.printTable([
        'KEYID\tTYPE\tIDENTITY',
        ...keys.map(({ keyID, subType = '', owner = '' }) => `${keyID}\t${subType.toUpperCase()}\t${owner}`),
      ]);
    else throw unknownFormat(output);
  },
});

function onlyKey(args: readonly string[]): string {
  const [keyID] = args;
  if (keyID === undefined || args.length > 1)
    throw new ArgoError('INVALID_ARGUMENT', 'Missing KEYID argument');
  return keyID;
}

const getCommand = command({
  use: 'get KEYID',
  short: 'Get the GPG public key with ID <KEYID> from the server',
  example: `  # Get a GPG public key with the specified KEYID in wide format (default).
  argocd gpg get KEYID
  
  # Get a GPG public key with the specified KEYID in JSON format.
  argocd gpg get KEYID -o json
  
  # Get a GPG public key with the specified KEYID in YAML format.
  argocd gpg get KEYID -o yaml`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
  },
  run: async (cli, args, { output }) => {
    const keyID = onlyKey(args);
    const service = keyService(await cli.connect());
    const key = await service.get({ keyID }, { signal: cli.signal });
    if (output === 'json' || output === 'yaml')
      return printResource(cli, typedJson('v1alpha1.GnuPGPublicKey', key), output);
    if (output !== 'wide' && output !== '') throw unknownFormat(output);
    cli.printLine(`Key ID:          ${key.keyID}`);
    cli.printLine(`Key fingerprint: ${key.fingerprint}`);
    cli.printLine(`Key subtype:     ${(key.subType ?? '').toUpperCase()}`);
    cli.printLine(`Key owner:       ${key.owner}`);
    cli.printLine(`Key data follows until EOF:\n${key.keyData}`);
  },
});

const addCommand = command({
  use: 'add',
  short: "Adds a GPG public key to the server's keyring",
  example: `  # Add a GPG public key to the server's keyring from a file.
  argocd gpg add --from /path/to/keyfile`,
  flags: {
    from: text({ short: 'f', usage: 'Path to the file that contains the GPG public key to import' }),
  },
  run: async (cli, _args, { from }) => {
    if (from === '') throw new ArgoError('INVALID_ARGUMENT', '--from is mandatory');
    const keyData = await cli.readFile(from);
    const service = keyService(await cli.connect());
    const publickey = { keyID: '', keyData };
    const { created, skipped = [] } = await service.create({ publickey }, { signal: cli.signal });
    const note =
      skipped.length > 0 ? `, and ${skipped.length} key(s) were skipped because they exist already` : '';
    cli.printLine(`Created ${created?.items?.length ?? 0} key(s) from input file${note}.`);
  },
});

const removeCommand = command({
  use: 'rm KEYID',
  short: "Removes a GPG public key from the server's keyring",
  flags: {},
  run: async (cli, args) => {
    const keyID = onlyKey(args);
    const service = keyService(await cli.connect());
    if (await cli.confirm(`Are you sure you want to remove '${keyID}'? [y/n] `)) {
      await service.delete({ keyID }, { signal: cli.signal });
      cli.printLine(`Deleted key with key ID ${keyID}`);
    } else cli.printLine(`The command to delete key with key ID '${keyID}' was cancelled.`);
  },
});

/** `argocd gpg` */
export const gpgCommand = group({
  use: 'gpg',
  short: 'Manage GPG keys used for signature verification',
  flags: {
    ...clientKubeFlags,
  },
  commands: [listCommand, getCommand, addCommand, removeCommand],
});
