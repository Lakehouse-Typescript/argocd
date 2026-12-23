/** Editing in the editor of the user, and showing differences with `diff`. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { splitWords } from '../shell-words.ts';
import { stringifyYaml } from '../yaml/index.ts';
import type { Cli } from './cli.ts';
import { GENERIC_ERROR } from './exit.ts';
import { runProgram } from './programs.ts';

const INSTRUCTIONS = `# Please edit the object below. Lines beginning with a '#' will be ignored,
# and an empty file will abort the edit. If an error occurs while saving this file will be
# reopened with the relevant failures."
`;

/**
 * Lets the user change a text until `save` accepts it. The messages of its errors are shown in the text. Fails when the
 * user changes nothing.
 */
export async function editText(
  cli: Cli,
  name: string,
  text: string,
  save: (text: string) => Promise<void>,
): Promise<void> {
  const [editor = 'vi', ...args] = (cli.env['EDITOR'] ?? '').split(/\s+/).filter(Boolean);
  let current = text;
  let problem = '';
  for (;;) {
    const shown = withComments(current, problem);
    const edited = await inTemporaryDirectory(async (directory) => {
      const path = await writePrivateFile(directory, name, shown);
      const { status, reason } = await runProgram(editor, [...args, path], cli.io);
      if (status !== 0) cli.fatal(reason, GENERIC_ERROR);
      return readFile(path, 'utf8');
    });
    if (edited === '' || edited === shown)
      cli.fatal('edit cancelled, no valid changes were saved', GENERIC_ERROR);
    current = withoutComments(edited);
    try {
      await save(current);
      return;
    } catch (error) {
      cli.signal.throwIfAborted();
      problem = errorMessage(error);
    }
  }
}

async function inTemporaryDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'argocd-'));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Only the user can read the file. */
async function writePrivateFile(directory: string, name: string, text: string): Promise<string> {
  const path = join(directory, fileName(name));
  await writeFile(path, text, { mode: 0o600 });
  return path;
}

/** The names come from the server, so they must not lead to another directory. */
const fileName = (name: string): string => name.replace(/^\.+$|[/\\\0]/g, '_') || '_';

function withComments(text: string, problem: string): string {
  const lines = problem.split('\n').filter((line) => line !== '');
  const comments = lines.map((line) => `# ${line}`).join('\n');
  return [INSTRUCTIONS, ...(comments === '' ? [] : [comments]), withoutComments(text)].join('\n');
}

const withoutComments = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

/** Shows the difference of two objects with `diff`, or the program in `KUBECTL_EXTERNAL_DIFF`. */
export async function showDifference(
  cli: Cli,
  name: string,
  live: object | undefined,
  target: object | undefined,
): Promise<void> {
  const textOf = (object: object | undefined): string => (object === undefined ? '' : stringifyYaml(object));
  try {
    const [program = 'diff', ...args] = splitWords(cli.env['KUBECTL_EXTERNAL_DIFF'] ?? '');
    await inTemporaryDirectory(async (directory) => {
      const targetPath = await writePrivateFile(directory, name, textOf(target));
      const livePath = await writePrivateFile(directory, `${name}-live.yaml`, textOf(live));
      await runProgram(program, [...args, livePath, targetPath], cli.io, { hasInput: false });
    });
  } catch (error) {
    // The command goes on like the original, which does not even say what is wrong.
    cli.signal.throwIfAborted();
    cli.log.warn(`cannot show the difference: ${errorMessage(error)}`);
  }
}
