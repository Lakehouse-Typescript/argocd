/** The program `argocd-dex`: runs Dex, the server for single sign-on, with the settings of Argo CD. */
import { constants } from 'node:fs';
import { access, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { generateDexConfig } from '../auth/dex-config.ts';
import type { Cli } from '../cli/cli.ts';
import { programCompletion } from '../cli/completion/program.ts';
import { FatalError } from '../cli/exit.ts';
import { helpCommand } from '../cli/help-command.ts';
import { kubeFlags } from '../cli/kube-flags.ts';
import { type FlagValues, text } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { isObject } from '../json/index.ts';
import type { ServerSettings } from '../settings/server-settings.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';
import { openHomeCluster, openSettings } from './cluster.ts';
import { DexProcess } from './dex-process.ts';
import { logFlags, switchFrom } from './flags.ts';
import { logStart, program, serverCommand, serviceCommand } from './program.ts';
import { serverKeyPair } from './tls.ts';

/** Where the configuration tells Dex to look for its certificate. */
const CERTIFICATE_FILE = '/tmp/tls.crt';
const KEY_FILE = '/tmp/tls.key';
const CONFIG_FILE = '/tmp/dex.yaml';

/** Fields that the log must not show. */
const SECRET_FIELDS = new Set(['clientSecret', 'secret', 'bindPW']);

const flags = (read: EnvironmentReader) => ({
  ...kubeFlags,
  ...logFlags(read, 'ARGOCD_DEX_SERVER'),
  'disable-tls': switchFrom(read, 'ARGOCD_DEX_SERVER_DISABLE_TLS', 'Disable TLS on the HTTP endpoint'),
});

const configFlags = (read: EnvironmentReader) => ({
  ...flags(read),
  out: text({ short: 'o', usage: 'Output to the specified file instead of stdout' }),
});

type Options = FlagValues<ReturnType<typeof flags>>;

/** The configuration for Dex, which logs like this program. */
const configOf = (cli: Cli, settings: ServerSettings, options: Options): string | undefined =>
  generateDexConfig(settings, {
    disableTls: options['disable-tls'],
    env: {
      ...cli.env,
      ARGOCD_LOG_FORMAT: options.logformat.toLowerCase() || 'text',
      ARGOCD_LOG_LEVEL: options.loglevel || 'info',
    },
    logger: cli.log,
  });

/** Runs Dex and starts it again when its configuration changes. */
const runCommand = serviceCommand({
  name: 'rundex',
  short: 'Runs dex generating a config using settings from the Argo CD configmap and secret',
  flags,
  async start(cli, options) {
    const { log } = cli;
    const home = openHomeCluster(cli, 'argocd-dex');
    logStart(cli, 'ArgoCD Dex Server', { namespace: home.namespace });
    const file = await findDex(cli);
    if (!options['disable-tls']) await writeKeyPair(cli);
    const { settings } = await openSettings(cli, home);
    const dex = cli.use(new DexProcess({ file, args: ['serve', CONFIG_FILE], io: cli.io, logger: log }));

    let config = configOf(cli, settings.getSettings(), options);
    const start = async (): Promise<void> => {
      if (config === undefined) {
        log.info('dex is not configured');
        await dex.stop();
        return;
      }
      log.debug(withoutSecrets(config));
      const next = config;
      await dex.restart(() => writePrivateFile(CONFIG_FILE, next));
    };
    const onChange = (changed: ServerSettings): void => {
      try {
        const next = configOf(cli, changed, options);
        if (next === config) {
          log.info('dex config unmodified');
          return;
        }
        config = next;
      } catch (error) {
        log.error(`The new configuration for dex is not used: ${errorMessage(error)}`);
        return;
      }
      log.info('dex config modified. restarting dex');
      start().catch((error: unknown) => log.error(`Failed to restart dex: ${errorMessage(error)}`));
    };
    const stopWatching = settings.subscribe(onChange);
    cli.use({ [Symbol.dispose]: stopWatching });
    await start();
    return undefined;
  },
});

/** Prints the configuration, or writes it to a file. */
const printCommand = serverCommand({
  name: 'gendexcfg',
  short: 'Generates a dex config from Argo CD settings',
  flags: configFlags,
  async run(cli, options) {
    const { settings } = await openSettings(cli, openHomeCluster(cli, 'argocd-dex'));
    const config = configOf(cli, settings.getSettings(), options);
    if (config === undefined) cli.log.info('dex is not configured');
    else if (options.out === '') cli.print(withoutClientSecrets(config));
    else await writeFile(cli.path(options.out), config, { mode: 0o600 });
  },
});

async function findDex({ env }: Cli): Promise<string> {
  for (const directory of (env['PATH'] ?? '').split(delimiter)) {
    const file = join(directory || '.', 'dex');
    try {
      await access(file, constants.X_OK);
      return file;
    } catch {
      // The next directory may have it.
    }
  }
  throw new ArgoError('NOT_FOUND', 'exec: "dex": executable file not found in $PATH');
}

async function writeKeyPair(cli: Cli): Promise<void> {
  try {
    const pair = await serverKeyPair(cli, '/tls', ['localhost', 'dexserver']);
    await writePrivateFile(CERTIFICATE_FILE, pair.certificate);
    await writePrivateFile(KEY_FILE, pair.privateKey);
  } catch (error) {
    throw new FatalError(`could not create TLS config: ${errorMessage(error)}`, 1, { cause: error });
  }
}

/** Writes a file that only this user can read. It is a new one, so nobody else can have prepared it as a link. */
async function writePrivateFile(path: string, content: string): Promise<void> {
  await rm(path, { force: true });
  await writeFile(path, content, { mode: 0o600, flag: 'wx' });
}

/** The configuration without the secrets of the clients of Dex. */
function withoutClientSecrets(config: string): string {
  const content = parseYaml(config);
  if (!isObject(content)) return config;
  const { staticClients } = content;
  if (!Array.isArray(staticClients)) return stringifyYaml(content);
  const masked = staticClients.map((client: unknown) =>
    isObject(client) && 'secret' in client ? { ...client, secret: '******' } : client,
  );
  return stringifyYaml({ ...content, staticClients: masked });
}

const withoutSecrets = (config: string): string => stringifyYaml(mask(parseYaml(config)));

function mask(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(mask);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      typeof inner === 'string' && SECRET_FIELDS.has(key) ? '********' : mask(inner),
    ]),
  );
}

export const dexProgram = program({
  use: 'argocd-dex',
  short: 'argocd-dex tools used by Argo CD',
  long: 'argocd-dex has internal utility tools used by Argo CD',
  commands: [printCommand, helpCommand('argocd-dex'), runCommand, ...programCompletion('argocd-dex')],
  run: (cli) => cli.showHelp(),
});
