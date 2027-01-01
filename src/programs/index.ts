/** All programs of Argo CD. One file can be started under any of their names, as in the image of the original. */
import { ARGO_CD_VERSION, VERSION } from '../version.ts';
import type { ProgramRunner } from './program.ts';

export type { ProgramRunner } from './program.ts';

/** The programs by name. Their code is loaded when they run. */
const PROGRAMS: Readonly<Record<string, () => Promise<ProgramRunner>>> = {
  'argocd-server': async () => (await import('./server.ts')).serverProgram,
  'argocd-application-controller': async () =>
    (await import('./application-controller.ts')).applicationControllerProgram,
  'argocd-repo-server': async () => (await import('./repo-server.ts')).repoServerProgram,
  'argocd-cmp-server': async () => (await import('./cmp-server.ts')).cmpServerProgram,
  'argocd-commit-server': async () => (await import('./commit-server.ts')).commitServerProgram,
  'argocd-dex': async () => (await import('./dex.ts')).dexProgram,
  'argocd-notifications': async () => (await import('./notifications.ts')).notificationsProgram,
  'argocd-git-ask-pass': async () => (await import('./git-ask-pass.ts')).gitAskPassProgram,
  'argocd-applicationset-controller': async () =>
    (await import('./applicationset-controller.ts')).applicationSetControllerProgram,
  'argocd-k8s-auth': async () => (await import('./k8s-auth.ts')).k8sAuthProgram,
};

/** The names of all programs except the client. */
export const programNames: readonly string[] = Object.keys(PROGRAMS);

/** Comes before the help of the client, which only knows its own commands. */
const INTRODUCTION = `Argo CD in one package.

  argocd --version   Print the installed version
  argocd serve       Run all of Argo CD in this process; see: argocd serve --help
  argocd <program>   Run one part of it, as in the pods of an installation:
                                ${wrapped(programNames, 80).join(`\n${' '.repeat(32)}`)}
  argocd <command>   Use a server, with the commands of the client argocd:

`;

/** Names separated by commas, in lines of at most that many characters. */
function wrapped(names: readonly string[], width: number): string[] {
  const lines = [''];
  for (const [index, name] of names.entries()) {
    const word = index === names.length - 1 ? name : `${name},`;
    const line = lines.at(-1) ?? '';
    if (line !== '' && line.length + word.length >= width) lines.push(word);
    else lines[lines.length - 1] = line === '' ? word : `${line} ${word}`;
  }
  return lines;
}

const isHelp = (args: readonly string[]): boolean =>
  args.length === 0 || (args.length === 1 && ['help', '--help', '-h'].includes(args[0] ?? ''));

/**
 * Loads the program with a name. Every other name stands for the client `argocd`. Unless it is that very name, the first
 * argument can be the name of another program, or `serve` for all of them in one process. It then also knows `--version`.
 */
export async function loadProgram(name: string): Promise<ProgramRunner> {
  if (Object.hasOwn(PROGRAMS, name)) {
    const load = PROGRAMS[name];
    if (load !== undefined) return load();
  }
  const cliName = name === 'argocd-ts' || name === 'argocd-typescript' ? name : 'argocd';
  const { runCli } = await import('../cli/run.ts');
  return async (args, io) => {
    const [first = '', ...rest] = args;
    if (first === 'serve') return (await import('./serve.ts')).serveProgram(rest, io);
    if (Object.hasOwn(PROGRAMS, first)) return (await loadProgram(first))(rest, io);
    if (args.length === 1 && first === '--version') {
      io.stdout.write(`${cliName} ${VERSION} (Argo CD ${ARGO_CD_VERSION})\n`);
      return 0;
    }
    if (isHelp(args)) io.stdout.write(INTRODUCTION.replaceAll('argocd ', cliName + ' '));
    return runCli(args, io, cliName);
  };
}
