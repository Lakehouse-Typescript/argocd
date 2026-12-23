/** The command `help`. */
import type { Cli } from './cli.ts';
import { type Command, findCommand, namesOfCommands, UnknownCommand } from './parser/command.ts';
import { helpText, usageText } from './parser/help.ts';

/** Makes the command `help` of a program with other commands. */
export const helpCommand = (program: string): Command => ({
  use: 'help [command]',
  short: 'Help about any command',
  long: `Help provides help for any command in the application.
Simply type ${program} help [path to command] for full details.`,
  complete: completeHelp,
  run: showHelp,
});

async function showHelp(cli: Cli, args: string[]): Promise<void> {
  const root = cli.node.parent ?? cli.node;
  try {
    cli.print(helpText((await findCommand(root, args)).node));
  } catch (error) {
    if (!(error instanceof UnknownCommand)) throw error;
    cli.io.stderr.write(`Unknown help topic [${args.map((arg) => `\`${arg}\``).join(' ')}]\n`);
    cli.io.stderr.write(usageText(root, false));
  }
}

async function completeHelp(cli: Cli, args: readonly string[], word: string): Promise<string[]> {
  try {
    return namesOfCommands((await findCommand(cli.node.root, args)).node.children, word);
  } catch (error) {
    if (error instanceof UnknownCommand) return [];
    throw error;
  }
}
