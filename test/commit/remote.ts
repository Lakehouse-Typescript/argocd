/** Bare repositories that the tests of the commit server push to. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommitMetrics } from '../../src/commit/metrics.ts';
import { GitCommitService, type GitCommitServiceOptions } from '../../src/commit/service.ts';
import type { CommitHydratedManifestsRequest } from '../../src/commit/types.ts';
import { credentialContext } from '../../src/git/creds.ts';
import type { Environment } from '../../src/git/env.ts';
import { command, temporaryDirectory } from '../git/support.ts';

/** The URL under which the tests know the repository. */
export const REPO_URL = 'https://git.example.com/guestbook.git';

/** A file of a commit: its content, or where a link leads to. */
export type TreeEntry = string | { link: string };

/** A commit for {@link importStream}. */
export interface CommitSpec {
  branch: string;
  files: Record<string, TreeEntry>;
  /** A note for the commit in the namespace of the hydrator. */
  note?: string;
}

const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`;

/** Input for `git fast-import` that makes commits with fixed dates, so that they have the same ids in every run. */
export const importStream = (commits: readonly CommitSpec[]): string =>
  commits
    .map(({ branch, files, note }) => {
      const committer = 'committer Test <test@example.com> 1700000000 +0000\n';
      const entries = Object.entries(files).map(([path, entry]) =>
        typeof entry === 'string'
          ? `M 100644 inline ${path}\n${data(entry)}`
          : `M 120000 inline ${path}\n${data(entry.link)}`,
      );
      const ref = `refs/heads/${branch}`;
      const commit = `commit ${ref}\n${committer}${data(`Add files to ${branch}\n`)}${entries.join('')}\n`;
      if (note === undefined) return commit;
      return `${commit}commit refs/notes/hydrator.metadata\n${committer}${data('note\n')}N inline ${ref}\n${data(note)}\n`;
    })
    .join('');

/** A bare repository on this machine that `git` finds under {@link REPO_URL}. */
export class Remote {
  readonly directory: string;
  /** Variables for `git` that lead to the repository and fix all dates. */
  readonly env: Environment;

  constructor(stream: string, env: Environment = {}) {
    const directory = temporaryDirectory();
    this.directory = join(directory, 'remote.git');
    command(directory, 'git', ['init', '--quiet', '--bare', '--initial-branch=main', this.directory]);
    this.git(['fast-import', '--quiet'], stream);
    const config = join(directory, 'gitconfig');
    writeFileSync(config, `[url "${this.directory}"]\n\tinsteadOf = ${REPO_URL}\n`);
    this.env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_DATE: '2025-01-02T03:04:05Z',
      GIT_COMMITTER_DATE: '2025-01-02T03:04:05Z',
      ...env,
    };
  }

  git(args: readonly string[], input = ''): string {
    return command(this.directory, 'git', args, { input });
  }

  /** All branches and notes with their commits. */
  refs(): string[] {
    return this.git(['for-each-ref', '--format=%(refname)=%(objectname)']).split('\n').filter(Boolean);
  }

  /** The files of a branch with their content. */
  files(branch: string): Record<string, string> {
    const names = this.git(['ls-tree', '-r', '--name-only', branch]).split('\n').filter(Boolean);
    return Object.fromEntries(names.map((name) => [name, this.git(['show', `${branch}:${name}`])]));
  }

  /** The note of the hydrator for a commit. */
  note(commit: string): string {
    return this.git(['notes', '--ref=hydrator.metadata', 'show', commit]);
  }

  /** A commit service that reaches the repository. */
  service(options: Partial<GitCommitServiceOptions> & { metrics?: CommitMetrics } = {}): GitCommitService {
    // The URL has no password, so nothing is stored.
    const store = { add: () => '', remove() {}, environment: () => ({}) };
    return new GitCommitService({ credentials: credentialContext({ store }), env: this.env, ...options });
  }
}

/** A request with one manifest for the path `app`. */
export const requestFor = (
  changes: Partial<CommitHydratedManifestsRequest> = {},
): CommitHydratedManifestsRequest => ({
  repo: { repo: REPO_URL },
  syncBranch: 'env/dev',
  targetBranch: 'env/dev-next',
  drySha: 'dry-1',
  commitMessage: 'hydrate',
  paths: [
    {
      path: 'app',
      manifests: [{ manifestJSON: '{"kind":"ConfigMap","data":{"a":"1"}}' }],
      commands: ['helm template .'],
    },
  ],
  readmeMessage: '# {{ .RepoURL }} {{ .DrySHA }}',
  ...changes,
});
