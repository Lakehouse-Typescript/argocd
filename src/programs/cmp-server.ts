/** The program `argocd-cmp-server`: runs a config management plugin next to the repo server. */
import type { Cli } from '../cli/cli.ts';
import { type FlagValues, text } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { isDiscoveryConfigured, readPluginConfig } from '../repo/plugin-config.ts';
import { PluginServer } from '../repo/plugin-server.ts';
import { VersionServer } from '../server/version.ts';
import { logFlags, tracingFlags } from './flags.ts';
import { logStart, program, serviceCommand } from './program.ts';
import { warnAboutTracing } from './tracing.ts';

const PREFIX = 'ARGOCD_CMP_SERVER';

const flags = (read: EnvironmentReader) => ({
  ...logFlags(read, PREFIX, 'trace|debug|info|warn|error'),
  'config-dir-path': text({
    usage:
      "Config management plugin configuration file location, Default is '/home/argocd/cmp-server/config/'",
    default: '/home/argocd/cmp-server/config',
  }),
  ...tracingFlags(read, PREFIX),
});

async function start(cli: Cli, options: FlagValues<ReturnType<typeof flags>>): Promise<undefined> {
  logStart(cli, 'ArgoCD ConfigManagementPlugin Server');
  const config = await readPluginConfig(options['config-dir-path']);
  const { name } = config.metadata;
  const { discover, version } = config.spec;
  if (!isDiscoveryConfigured(discover)) {
    const fullName = JSON.stringify(version ? `${name}-${version}` : name);
    cli.log.info(
      `No discovery configuration is defined for plugin ${name}. To use this plugin, specify ${fullName} in the Application's spec.source.plugin.name field.`,
    );
  }
  warnAboutTracing(cli, options);
  cli.use(
    await PluginServer.start({
      config,
      env: cli.env,
      services: { 'version.VersionService': new VersionServer({ disableAuth: true }) },
      logger: cli.log,
    }),
  );
}

export const cmpServerProgram = program(
  serviceCommand({
    name: 'argocd-cmp-server',
    short: 'Run ArgoCD ConfigManagementPlugin Server',
    long: 'ArgoCD ConfigManagementPlugin Server is an internal service which runs as sidecar container in reposerver deployment. The following configuration options are available:',
    flags,
    start,
  }),
  false,
);
