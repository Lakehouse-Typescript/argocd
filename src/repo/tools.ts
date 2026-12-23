/** Helpers for running `helm` and `kustomize`. */
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ArgoError } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { quote } from '../gotemplate/strconv.ts';

/** The command line as users see it: arguments with spaces are in quotes. */
export const commandLine = (command: string, args: readonly string[]): string =>
  [command, ...args].map((arg) => (arg === '' ? '""' : /[\s\u0085]/.test(arg) ? quote(arg) : arg)).join(' ');

/** Rejects values that a tool would take for options. */
export function rejectOptions(values: readonly string[], what: string): void {
  const option = values.find((value) => value.startsWith('-'));
  if (option !== undefined) {
    throw new ArgoError('INVALID_ARGUMENT', `invalid ${what} ${quote(option)}: must not start with '-'`);
  }
}

async function findExecutable(name: string, env: Environment): Promise<string | undefined> {
  for (const directory of (env['PATH'] ?? '').split(delimiter)) {
    const path = join(directory || '.', name);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Try the next directory.
    }
  }
  return undefined;
}

/**
 * Kustomize passes the parts of a remote base to `git fetch` without marking where the options end, so that a ref
 * like `--upload-pack=<command>` would run a command (GHSA-9v9p-x54c-58gc). This stands in for `git`, and refuses
 * a `fetch` that it does not know.
 */
const gitWrapper = (realGit: string): string => `#!/bin/sh
REAL_GIT='${realGit}'
if [ "$1" != "fetch" ]; then
	exec "$REAL_GIT" "$@"
fi
if [ "$#" -eq 4 ] && [ "$2" = "--depth=1" ]; then
	exec "$REAL_GIT" "$1" "$2" --end-of-options "$3" "$4"
fi
echo "git wrapper: unrecognized 'git fetch' invocation, refusing (see GHSA-9v9p-x54c-58gc)" >&2
exit 1
`;

/**
 * Kustomize lets a kustomization choose the directories from which `helm` loads plugins, and the release name, which
 * may be an option such as `--post-renderer`; both can run commands (GHSA-fw5c-w8rc-j7fx, GHSA-43vj-mr2c-f2gw).
 * This stands in for `helm`, uses an empty directory for plugins, and refuses such options.
 */
const helmWrapper = (realHelm: string, dataHome: string): string => `#!/bin/sh
REAL_HELM='${realHelm}'
export HELM_DATA_HOME='${dataHome}'
export HELM_CONFIG_HOME='${dataHome}'
export HELM_PLUGINS='${dataHome}/plugins'
for arg in "$@"; do
	case "$arg" in
	--post-renderer|--post-renderer=*|--post-renderer-args|--post-renderer-args=*)
		echo "helm wrapper: refusing post-renderer flag from kustomize helm chart inflation (see GHSA-43vj-mr2c-f2gw)" >&2
		exit 1
		;;
	esac
done
if [ "$1" = template ] && [ "$#" -ge 2 ]; then
	case "$2" in
	--generate-name) ;;
	-* | *[!a-z0-9.-]*)
		echo "helm wrapper: refusing invalid helm release name from kustomize helm chart inflation (see GHSA-43vj-mr2c-f2gw)" >&2
		exit 1
		;;
	esac
fi
exec "$REAL_HELM" "$@"
`;

/** Runs `work` with an environment in which `git` and `helm` are wrappers that refuse injected options. */
export async function withToolWrappers<T>(
  env: Environment,
  work: (env: Environment) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'argocd-tools-'));
  try {
    const dataHome = join(directory, 'data');
    const tools = join(directory, 'bin');
    await Promise.all([mkdir(dataHome, { mode: 0o700 }), mkdir(tools, { mode: 0o700 })]);
    for (const [name, script] of [
      ['git', gitWrapper],
      ['helm', (path: string) => helmWrapper(path, dataHome)],
    ] as const) {
      const path = await findExecutable(name, env);
      // Without the tool there is nothing to protect.
      if (path === undefined) continue;
      if (/['\n]/.test(path)) {
        throw new ArgoError(
          'CONFIG_INVALID',
          `the path of ${name} ${quote(path)} has an unexpected character`,
        );
      }
      await writeFile(join(tools, name), script(path), { mode: 0o700 });
    }
    return await work({ ...env, PATH: `${tools}${env['PATH'] ? delimiter + env['PATH'] : ''}` });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
