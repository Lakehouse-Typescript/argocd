/** The program `argocd-git-ask-pass`: gives `git` the user name and password that the repo server has for it. */
import { ArgoError } from '../errors.ts';
import { readCredential } from '../git/askpass-call.ts';
import { program } from './program.ts';

export const gitAskPassProgram = program(
  {
    use: 'argocd-git-ask-pass',
    short: 'Argo CD git credential helper',
    async run(cli, args) {
      const [prompt] = args;
      if (prompt === undefined || args.length > 1)
        throw new ArgoError('INVALID_ARGUMENT', `expected 1 argument, got ${args.length}`);
      cli.printLine(await readCredential(prompt, cli.env));
    },
  },
  false,
);
