/** All programs of Argo CD. One file can be started under any of their names, as in the image of the original. */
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

/**
 * Loads the program with a name. Every other name stands for the client `argocd`. Unless it is that very name, the first
 * argument can be the name of another program, or `serve` for all of them in one process.
 */
export async function loadProgram(name: string): Promise<ProgramRunner> {
  if (Object.hasOwn(PROGRAMS, name)) {
    const load = PROGRAMS[name];
    if (load !== undefined) return load();
  }
  const { runCli } = await import('../cli/run.ts');
  if (name === 'argocd') return runCli;
  return async (args, io) => {
    const [first = '', ...rest] = args;
    if (first === 'serve') return (await import('./serve.ts')).serveProgram(rest, io);
    if (Object.hasOwn(PROGRAMS, first)) return (await loadProgram(first))(rest, io);
    return runCli(args, io);
  };
}
