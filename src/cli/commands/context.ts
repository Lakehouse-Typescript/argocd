/** `argocd context`: the contexts of the local configuration. */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError } from '../../errors.ts';
import { pathError } from '../../files.ts';
import type { Cli } from '../cli.ts';
import {
  configDirectory,
  deleteLocalConfig,
  type LocalConfig,
  readLocalConfig,
  writeLocalConfig,
} from '../local-config.ts';
import { command } from '../parser/command.ts';
import { bool } from '../parser/flags.ts';

/** `argocd context` */
export const contextCommand = command({
  use: 'context [CONTEXT]',
  aliases: ['ctx'],
  short: 'Switch between contexts',
  example: `# List Argo CD Contexts
argocd context

# Switch Argo CD context
argocd context cd.argoproj.io

# Delete Argo CD context
argocd context cd.argoproj.io --delete`,
  flags: { delete: bool({ usage: 'Delete the context instead of switching to it' }) },
  run: async (cli, [name], flags) => {
    const config = requireConfig(cli);
    if (flags.delete) await deleteContext(cli, config, name ?? cli.exitWithHelp());
    else if (name === undefined) printContexts(cli, config);
    else await switchContext(cli, config, name);
  },
});

/** The local configuration. Ends the command when there is none. */
export function requireConfig(cli: Cli): LocalConfig {
  const config = readLocalConfig(cli.options.config);
  if (config !== undefined) return config;
  cli.printLine('No local configuration found');
  return cli.exit(1);
}

async function deleteContext(cli: Cli, config: LocalConfig, name: string): Promise<void> {
  if (!config.removeContext(name)) throw new ArgoError('NOT_FOUND', `context ${name} does not exist`);
  if (config.servers.length === 0) await deleteLocalConfig(cli.options.config);
  else {
    if (config.currentContext === name) config.currentContext = '';
    await writeLocalConfig(config, cli.options.config);
  }
  cli.printLine(`Context '${name}' deleted`);
}

function printContexts(cli: Cli, config: LocalConfig): void {
  const rows = config.contexts.map(({ name }) => {
    const context = config.resolve(name);
    return `${config.currentContext === name ? '*' : ' '}\t${name}\t${context.server.server}`;
  });
  cli.printTable(['CURRENT\tNAME\tSERVER', ...rows]);
}

async function switchContext(cli: Cli, config: LocalConfig, wanted: string): Promise<void> {
  const previousPath = join(configDirectory(cli.env), '.prev-ctx');
  const name = wanted === '-' ? await readPrevious(previousPath) : wanted;
  if (config.currentContext === name) {
    cli.printLine(`Already at context '${name}'`);
    return;
  }
  try {
    config.resolve(name);
  } catch (error) {
    cli.fatal(error instanceof Error ? error.message : '');
  }
  const previous = config.currentContext;
  config.currentContext = name;
  await writeLocalConfig(config, cli.options.config);
  await writeFile(previousPath, previous, { mode: 0o644 }).catch((error: unknown) => {
    throw pathError('open', previousPath, error);
  });
  cli.printLine(`Switched to context '${name}'`);
}

const readPrevious = (path: string): Promise<string> =>
  readFile(path, 'utf8').catch((error: unknown) => {
    throw pathError('open', path, error);
  });
