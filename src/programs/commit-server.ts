/** The program `argocd-commit-server`: pushes manifests to Git for the source hydrator. */
import type { Cli } from '../cli/cli.ts';
import { type FlagValues, int, text } from '../cli/parser/flags.ts';
import {
  CommitServer,
  commitMetrics,
  commitServerHandlers,
  commitServerOptionsFromEnv,
} from '../commit/index.ts';
import type { EnvironmentReader } from '../env.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { logFlags } from './flags.ts';
import { serveGrpc } from './grpc-service.ts';
import { logStart, program, serviceCommand } from './program.ts';

const PREFIX = 'ARGOCD_COMMIT_SERVER';

const flags = (read: EnvironmentReader) => {
  const textFrom = (name: string, fallback: string, usage: string) =>
    text({ usage, default: read.text(`${PREFIX}_${name}`, fallback) });
  return {
    ...logFlags(read, PREFIX),
    address: textFrom('LISTEN_ADDRESS', '0.0.0.0', 'Listen on given address for incoming connections'),
    port: int({ usage: 'Listen on given port for incoming connections', default: 8086 }),
    'metrics-address': textFrom('METRICS_LISTEN_ADDRESS', '0.0.0.0', 'Listen on given address for metrics'),
    'metrics-port': int({ usage: 'Start metrics server on given port', default: 8087 }),
    'signing-key-path': textFrom(
      'SIGNING_KEY_PATH',
      '',
      'Path to the ASCII-armored GPG private key used to sign hydrated commits. Setting this enables signing; when set, the commit server fails at startup if the key cannot be loaded.',
    ),
    'signing-key-passphrase-file': textFrom(
      'SIGNING_KEY_PASSPHRASE_FILE',
      '',
      'Optional path to a file containing the passphrase for the signing key.',
    ),
  };
};

async function start(cli: Cli, options: FlagValues<ReturnType<typeof flags>>): Promise<undefined> {
  logStart(cli, 'Argo CD Commit Server', { port: options.port });
  const registry = new MetricsRegistry();
  const env = {
    ...cli.env,
    [`${PREFIX}_SIGNING_KEY_PATH`]: options['signing-key-path'],
    [`${PREFIX}_SIGNING_KEY_PASSPHRASE_FILE`]: options['signing-key-passphrase-file'],
  };
  const server = cli.use(
    await CommitServer.start({
      ...commitServerOptionsFromEnv(env),
      metrics: commitMetrics(registry),
      logger: cli.log,
    }),
  );
  await serveGrpc(cli, {
    name: 'argocd-commit-server',
    services: commitServerHandlers(server),
    registry,
    address: options.address,
    port: options.port,
    metricsAddress: options['metrics-address'],
    metricsPort: options['metrics-port'],
  });
}

export const commitServerProgram = program(
  serviceCommand({
    name: 'argocd-commit-server',
    short: 'Run Argo CD Commit Server',
    long: 'Argo CD Commit Server is an internal service which commits and pushes hydrated manifests to git. This command runs Commit Server in the foreground.',
    flags,
    start,
  }),
);
