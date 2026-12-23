/** Arguments that are not flags. */
import type { Cli } from './cli.ts';

interface Texts {
  1: [string];
  2: [string, string];
  3: [string, string, string];
  4: [string, string, string, string];
}

/** The arguments of a command that needs exactly `count` of them. Shows the help if there are more or fewer. */
export function takeArguments<N extends keyof Texts>(cli: Cli, args: readonly string[], count: N): Texts[N] {
  return args.length === count ? (args as unknown[] as Texts[N]) : cli.exitWithHelp();
}

/** The only argument of a command. */
export const onlyArgument = (cli: Cli, args: readonly string[]): string => takeArguments(cli, args, 1)[0];
