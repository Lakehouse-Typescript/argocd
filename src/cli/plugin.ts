/** Plugins: programs `argocd-NAME` in the directories of `PATH`. */
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { Environment } from '../env.ts';
import { errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { compareStrings } from '../json/index.ts';
import { CommandError, Exit } from './exit.ts';
import type { CliIo } from './io.ts';
import type { CliLog } from './log.ts';
import { runProgram } from './programs.ts';

const PREFIX = 'argocd-';

/**
 * Runs the plugin that the first argument names with the other arguments. False when there is none. Ends with the
 * status of the plugin.
 */
export async function runPlugin(args: readonly string[], io: CliIo, log: CliLog): Promise<boolean> {
  const [name = '', ...rest] = args;
  const path = findPlugin(name, io, log);
  if (path === undefined) return false;
  const end = await runProgram(path, rest, io).catch((error: unknown) => {
    throw new CommandError(errorMessage(error), { cause: error });
  });
  if (end.status === 0) return true;
  io.stdout.write(`Error: ${end.reason}\n`);
  throw new Exit(end.status);
}

/** Looks for a plugin. One in a relative directory of `PATH` is never used, because the current directory may be anybody's. */
function findPlugin(name: string, { env, cwd }: CliIo, log: CliLog): string | undefined {
  const file = `${PREFIX}${name}`;
  const problem = (reason: string): string => `exec: ${quote(file)}: ${reason}`;
  // Go would look for a name with a slash in the current directory.
  const directories = /[/\\]/.test(name) ? [] : (env['PATH'] ?? '').split(delimiter);
  const found = directories
    .map((directory) => join(directory || '.', file))
    .find((path) => isExecutable(resolve(cwd, path)));
  if (found === undefined) {
    log.warn(`error looking for plugin '${file}': ${problem('executable file not found in $PATH')}`);
    return undefined;
  }
  if (isAbsolute(found)) return found;
  log.error(
    `Plugin '${file}' found in relative path: ${problem('cannot run executable found relative to current directory')}`,
  );
  return undefined;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The names of all plugins, for the completion in a shell. */
export function listPlugins(env: Environment): string[] {
  const names = new Set<string>();
  for (const directory of (env['PATH'] ?? '').split(delimiter).filter(Boolean))
    for (const file of filesIn(directory))
      if (
        file.startsWith(PREFIX) &&
        file !== PREFIX &&
        !file.includes('\\') &&
        isExecutable(join(directory, file))
      )
        names.add(file.slice(PREFIX.length));
  return [...names].sort(compareStrings);
}

function filesIn(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}
