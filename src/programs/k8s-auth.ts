/** The program `argocd-k8s-auth`: gives Kubernetes clients a token for clusters of AWS, Google Cloud and Azure. */
import type { Cli } from '../cli/cli.ts';
import { programCompletion } from '../cli/completion/program.ts';
import { Defaults } from '../cli/defaults.ts';
import { CommandError } from '../cli/exit.ts';
import { helpCommand } from '../cli/help-command.ts';
import type { CliIo } from '../cli/io.ts';
import type { CliLog } from '../cli/log.ts';
import { type Command, command, findCommand, Node, UnknownCommand } from '../cli/parser/command.ts';
import { text } from '../cli/parser/flags.ts';
import { runPlugin } from '../cli/plugin.ts';
import { runCommand } from '../cli/run.ts';
import { azureLogin } from '../cloud/azure-login.ts';
import { eksToken } from '../cloud/eks-token.ts';
import { GoogleCredentials } from '../cloud/google.ts';
import type { AccessToken } from '../cloud/oauth.ts';
import { timestamp } from '../duration.ts';
import type { ProgramRunner } from './program.ts';

const NAME = 'argocd-k8s-auth';

/** GKE knows service accounts by their email address only with the second one. */
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
];

/** Prints a token in the form that Kubernetes clients expect from their plugins. */
function printToken(cli: Cli, { token, expiresAt }: AccessToken): void {
  const credential = {
    kind: 'ExecCredential',
    apiVersion: 'client.authentication.k8s.io/v1beta1',
    spec: { interactive: false },
    status: { expirationTimestamp: timestamp(expiresAt), token },
  };
  cli.print(JSON.stringify(credential));
}

const awsCommand = command({
  use: 'aws',
  flags: {
    'cluster-name': text({ usage: 'AWS Cluster name' }),
    'role-arn': text({ usage: 'AWS Role ARN' }),
    profile: text({ usage: 'AWS Profile' }),
  },
  async run(cli, _, { 'cluster-name': clusterName, 'role-arn': roleArn, profile }) {
    const { env, signal } = cli;
    printToken(cli, await eksToken({ env, signal, clusterName, roleArn, profile }));
  },
});

const gcpCommand: Command = {
  use: 'gcp',
  async run(cli) {
    const credentials = new GoogleCredentials({ env: cli.env, scopes: GOOGLE_SCOPES });
    printToken(cli, await credentials.token(cli.signal));
  },
};

const azureCommand: Command = {
  use: 'azure',
  async run(cli) {
    printToken(cli, await azureLogin({ env: cli.env, signal: cli.signal }));
  },
};

const root: Command = {
  use: NAME,
  short: 'argocd-k8s-auth a set of commands to generate k8s auth token',
  commands: [awsCommand, gcpCommand, azureCommand, helpCommand(NAME), ...programCompletion(NAME)],
  run: (cli) => cli.showHelp(),
};

/** Runs a plugin like the client does. Without one, the error names the client as the original does. */
async function runOther(args: readonly string[], io: CliIo, log: CliLog): Promise<boolean> {
  if (await runPlugin(args, io, log)) return true;
  try {
    await findCommand(new Node(root, new Defaults(io.env)), args);
  } catch (error) {
    if (!(error instanceof UnknownCommand)) throw error;
    throw new CommandError(`${error.message}\nRun 'argocd --help' for usage.`, { cause: error });
  }
  return false;
}

/** Runs `argocd-k8s-auth`. */
export const k8sAuthProgram: ProgramRunner = (args, io) =>
  runCommand({ root: () => root, args, io, fallback: runOther });
