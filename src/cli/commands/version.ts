/** `argocd version` */
import type { messages } from '../../rpc/index.ts';
import { ARGO_CD_VERSION, VERSION } from '../../version.ts';
import type { Cli } from '../cli.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { command } from '../parser/command.ts';
import { bool, text } from '../parser/flags.ts';

/** What the program says about itself. The fields are those of the original, without what only Go programs have. */
const CLIENT = {
  /** The version that is followed comes first, because scripts compare it with the one of the server. */
  Version: `v${ARGO_CD_VERSION}+argocd-typescript.${VERSION}`,
  BuildDate: '1970-01-01T00:00:00Z',
  GitCommit: '',
  GitTag: '',
  GitTreeState: '',
  GoVersion: `node${process.versions.node}`,
  Compiler: 'v8',
  Platform: `${process.platform}/${process.arch === 'x64' ? 'amd64' : process.arch}`,
  KubectlVersion: '',
  ExtraBuildInfo: '',
};

/** `argocd version` */
export const versionCommand = command({
  use: 'version',
  short: 'Print version information',
  example: `  # Print the full version of client and server to stdout
  argocd version

  # Print only full version of the client - no connection to server will be made
  argocd version --client

  # Print the full version of client and server in JSON format
  argocd version -o json

  # Print only client and server core version strings in YAML format
  argocd version --short -o yaml
`,
  flags: {
    ...clientKubeFlags,
    client: bool({ usage: 'client version only (no server required)' }),
    output: text({
      short: 'o',
      usage: 'Output format. One of: json|yaml|wide|short',
      default: 'wide',
    }),
    short: bool({ usage: 'print just the version number' }),
  },
  run: async (cli, _args, { client, output, short }) => {
    if (output === 'yaml' || output === 'json') await printObject(cli, client, short, output);
    else if (output === 'wide' || output === 'short' || output === '') {
      const isShort = short || output === 'short';
      cli.print(clientText(isShort));
      if (!client) cli.print(serverText(await serverVersion(cli), isShort));
    } else cli.fatal(`unknown output format: ${output}`);
  },
});

async function serverVersion(cli: Cli): Promise<messages.VersionMessage> {
  const client = await cli.connect();
  return client.service('version.VersionService').version({ signal: cli.signal });
}

async function printObject(cli: Cli, onlyClient: boolean, isShort: boolean, format: string): Promise<void> {
  const { orderedJson, printResource, typedJson } = await import('../output.ts');
  const client = isShort ? { argocd: CLIENT.Version } : orderedJson(CLIENT);
  if (onlyClient) {
    printResource(cli, orderedJson({ client }), format);
    return;
  }
  const version = await serverVersion(cli);
  const server = isShort
    ? { 'argocd-server': version.Version ?? '' }
    : typedJson('version.VersionMessage', version);
  printResource(cli, orderedJson({ client, server }), format);
}

function clientText(isShort: boolean): string {
  const first = `argocd: ${CLIENT.Version}\n`;
  if (isShort) return first;
  const names = ['BuildDate', 'GitCommit', 'GitTreeState', 'GoVersion', 'Compiler', 'Platform'] as const;
  return first + names.map((name) => `  ${name}: ${CLIENT[name]}\n`).join('');
}

const SERVER_FIELDS = [
  ['BuildDate', 'BuildDate'],
  ['GitCommit', 'GitCommit'],
  ['GitTreeState', 'GitTreeState'],
  ['GitTag', 'GitTag'],
  ['GoVersion', 'GoVersion'],
  ['Compiler', 'Compiler'],
  ['Platform', 'Platform'],
  ['ExtraBuildInfo', 'ExtraBuildInfo'],
  ['Kustomize Version', 'KustomizeVersion'],
  ['Helm Version', 'HelmVersion'],
  ['Kubectl Version', 'KubectlVersion'],
  ['Jsonnet Version', 'JsonnetVersion'],
] as const;

function serverText(version: messages.VersionMessage, isShort: boolean): string {
  const first = `argocd-server: ${version.Version ?? ''}\n`;
  if (isShort) return first;
  const lines = SERVER_FIELDS.filter(([, name]) => version[name]);
  return first + lines.map(([label, name]) => `  ${label}: ${version[name]}\n`).join('');
}
