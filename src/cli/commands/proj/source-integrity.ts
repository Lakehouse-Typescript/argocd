/** `argocd proj source-integrity git policies`: which signatures the commits of a project need. */
import type { AppProject, SourceIntegrityGitPolicy } from '../../../api/types.ts';
import { errorMessage } from '../../../errors.ts';
import { toKeyId } from '../../../git/gpg.ts';
import { quote } from '../../../gotemplate/strconv.ts';
import { compareStrings } from '../../../json/index.ts';
import { onlyArgument, takeArguments } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { CommandError } from '../../exit.ts';
import { parseNumber } from '../../numbers.ts';
import { command, group } from '../../parser/command.ts';
import { bool, text, textList } from '../../parser/flags.ts';
import { openProject, updateProject } from './common.ts';

/** These commands print their errors as errors of the command line. */
async function withCommandError<T>(context: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new CommandError(`${context}: ${errorMessage(error)}`, { cause: error });
  }
}

const open = (cli: Cli, name: string) =>
  withCommandError(`failed getting project ${quote(name)}`, openProject(cli, name));

const update = (cli: Cli, client: ApiClient, project: AppProject, name: string): Promise<void> =>
  withCommandError(`failed updating project ${quote(name)}`, updateProject(cli, client, project));

type Policies = SourceIntegrityGitPolicy[];

/** The policies of a project. Throws when it has none. */
function policiesOf({ spec }: AppProject, name: string): Policies {
  const policies = spec.sourceIntegrity?.git?.policies;
  if (!policies?.length)
    throw new CommandError(`no source integrity git policies defined for project ${quote(name)}`);
  return policies;
}

/** Reads the id of a policy, which is its place in the list. */
function policyIndex(text: string, count: number): number {
  let index: number;
  try {
    index = parseNumber(text);
  } catch {
    throw new CommandError(`invalid POLICY_ID '${text}'`);
  }
  if (index < 0 || index >= count)
    throw new CommandError(`the POLICY_ID ${index} is out of range (0-${count - 1})`);
  return index;
}

function keyIdOf(key: string): string {
  try {
    return toKeyId(key);
  } catch (error) {
    // Quirk of the original: the message does not show the key itself.
    throw new CommandError(`invalid GPG key ID '': ${errorMessage(error)}`);
  }
}

const urlsOf = (policy: SourceIntegrityGitPolicy | undefined): string[] =>
  (policy?.repos ?? []).map(({ url }) => url);

function printPolicies(cli: Cli, policies: Policies): void {
  const rows = policies.map((policy, index) => {
    const { mode = '<none>', keys } = policy?.gpg ?? {};
    return [index, mode, keys?.join(', ') || '<none>', urlsOf(policy).join(', ') || '<none>'].join('\t');
  });
  cli.printTable(['ID\tGPG-MODE\tGPG-KEYS\tREPO-URLS', ...rows]);
}

const MODES = ['strict', 'head', 'none'] as const;

function modeOf(text: string): (typeof MODES)[number] {
  const mode = MODES.find((known) => known === text);
  if (mode !== undefined) return mode;
  throw new CommandError(
    text === '' ? 'gpg-mode must be set' : 'gpg-mode must be one of: strict, head, none',
  );
}

/** Warns about a policy that cannot work. */
async function warnOnProblems(cli: Cli, client: ApiClient, policy: SourceIntegrityGitPolicy): Promise<void> {
  if (urlsOf(policy).length === 0)
    cli.printNote('Warning: Policy has no repository URLs and will never be used');
  const keys = policy.gpg?.keys ?? [];
  if (keys.length === 0) {
    cli.printNote('Warning: Policy has no GPG keys and will never validate any revision');
    return;
  }
  const { items = [] } = await withCommandError(
    'failed listing GPG keys',
    client.service('gpgkey.GPGKeyService').list({}, { signal: cli.signal }),
  );
  const known = new Set((items ?? []).map(({ keyID }) => keyID));
  const missing = [...new Set(keys)].filter((key) => !known.has(key)).sort(compareStrings);
  if (missing.length > 0)
    cli.printNote(`Warning: Following GPG keys are not in repo-server keyring: ${missing.join(', ')}`);
}

const listCommand = command({
  use: 'list PROJECT',
  short: 'List git source integrity policies',
  long: `List git source integrity policies.

The listed policy ID is used to identify given policy in delete and update commands.`,
  example: `  # List all git policies for project PROJECT.
  argocd proj source-integrity git policies list PROJECT`,
  flags: {},
  run: async (cli, args) => {
    const name = onlyArgument(cli, args);
    const { project } = await open(cli, name);
    printPolicies(cli, policiesOf(project, name));
  },
});

const addCommand = command({
  use: 'add PROJECT',
  short: 'Add a git source integrity policy',
  example: `  # Add a new git policy with repo URLs and GPG settings
  argocd proj source-integrity git policies add PROJECT \\
  --repo-url 'https://github.com/foo/*' \\
  --gpg-mode strict \\
  --gpg-key D56C4FCA57A46444`,
  flags: {
    'gpg-key': textList({ usage: 'GPG key ID (can be repeated)' }),
    'gpg-mode': text({ usage: 'GPG verification mode (strict, head, or none)' }),
    'repo-url': textList({ usage: 'Repository URL pattern (can be repeated)' }),
  },
  run: async (cli, args, flags) => {
    const name = onlyArgument(cli, args);
    const { client, project } = await open(cli, name);
    const mode = modeOf(flags['gpg-mode']);
    const policy: SourceIntegrityGitPolicy = {
      repos: flags['repo-url'].map((url) => ({ url })),
      gpg: { mode, keys: flags['gpg-key'].map(keyIdOf) },
    };
    await warnOnProblems(cli, client, policy);
    const { spec } = project;
    const policies = [...(spec.sourceIntegrity?.git?.policies ?? []), policy];
    spec.sourceIntegrity = { ...spec.sourceIntegrity, git: { ...spec.sourceIntegrity?.git, policies } };
    await update(cli, client, project, name);
    printPolicies(cli, policies);
  },
});

const confirmed = async (cli: Cli, question: string): Promise<boolean> => {
  const isConfirmed = (await cli.prompt.choice(question, 'yes', 'no', 'all')) === 'y';
  if (!isConfirmed) cli.printLine('Aborted by user.');
  return isConfirmed;
};

const deleteCommand = command({
  use: 'delete PROJECT POLICY_ID...',
  short: 'Delete a git source integrity policy',
  example: `  # Delete git policy at index 1 and 3 from project named PROJECT
  argocd proj source-integrity git policies delete PROJECT 1 3`,
  flags: {
    yes: bool({ short: 'y', usage: 'Skip explicit confirmation' }),
  },
  run: async (cli, args, { yes }) => {
    const [name, ...ids] = args;
    if (name === undefined || ids.length === 0) return cli.exitWithHelp();
    const { client, project } = await open(cli, name);
    const policies = policiesOf(project, name);
    const deleted = new Set(ids.map((id) => policyIndex(id, policies.length)));
    const list = [...deleted].map(String).sort(compareStrings).join(', ');
    const question = `Are you sure you want to delete policies ${list} from project ${quote(name)}? [y/N] `;
    if (!yes && !(await confirmed(cli, question))) return;
    const left = policies.filter((_policy, index) => !deleted.has(index));
    if (left.length === 0) delete project.spec.sourceIntegrity;
    else project.spec.sourceIntegrity = { ...project.spec.sourceIntegrity, git: { policies: left } };
    await update(cli, client, project, name);
  },
});

const updateCommand = command({
  use: 'update PROJECT POLICY_ID',
  short: 'Update a git source integrity policy',
  example: `  # Update policy at index to set specific repo URLs, removing the old ones
  argocd proj source-integrity git policies update PROJECT POLICY_ID \\
  --repo-url 'https://github.com/foo/*'
  
  # Update policy at index to add and remove repo URLs
  argocd proj source-integrity git policies update PROJECT POLICY_ID \\
  --add-repo-url 'https://github.com/bar/*' \\
  --delete-repo-url 'https://github.com/foo/*'
  
  # Update policy GPG mode and keys
  argocd proj source-integrity git policies update PROJECT POLICY_ID \\
  --gpg-mode strict \\
  --add-gpg-key D56C4FCA57A46444`,
  flags: {
    'add-gpg-key': textList({ usage: 'Add GPG key ID' }),
    'add-repo-url': textList({ usage: 'Add repository URL pattern' }),
    'delete-gpg-key': textList({ usage: 'Delete GPG key ID' }),
    'delete-repo-url': textList({ usage: 'Delete repository URL pattern' }),
    'gpg-key': textList({ usage: 'Set GPG key ID (replaces existing)' }),
    'gpg-mode': text({ usage: 'Set GPG verification mode (strict, head, or none)' }),
    'repo-url': textList({ usage: 'Set repository URL pattern (replaces existing)' }),
    yes: bool({ short: 'y', usage: 'Skip explicit confirmation' }),
  },
  run: async (cli, args, flags) => {
    const [name, id] = takeArguments(cli, args, 2);
    const { client, project } = await open(cli, name);
    const policies = policiesOf(project, name);
    const index = policyIndex(id, policies.length);
    const current = policies[index];
    const { 'gpg-key': keys, 'add-gpg-key': addedKeys, 'delete-gpg-key': deletedKeys } = flags;
    if (keys.length > 0 && addedKeys.length + deletedKeys.length > 0)
      throw new CommandError('option --gpg-key, cannot be combined with --add-gpg-key or --delete-gpg-key');
    const { 'repo-url': urls, 'add-repo-url': addedUrls, 'delete-repo-url': deletedUrls } = flags;
    if (urls.length > 0 && addedUrls.length + deletedUrls.length > 0)
      throw new CommandError(
        'option --repo-url, cannot be combined with --add-repo-url or --delete-repo-url',
      );
    const keptUrls = (urls.length > 0 ? urls : urlsOf(current)).filter((url) => !deletedUrls.includes(url));
    const mode = modeOf(flags['gpg-mode'] || (current?.gpg?.mode ?? ''));
    const deletedIds = deletedKeys.map(keyIdOf);
    const keptKeys = (keys.length > 0 ? keys.map(keyIdOf) : (current?.gpg?.keys ?? [])).filter(
      (key) => !deletedIds.includes(comparable(key)),
    );
    const policy: SourceIntegrityGitPolicy = {
      ...current,
      repos: withAdded(keptUrls, addedUrls, (url) => url).map((url) => ({ url })),
      gpg: { mode, keys: withAdded(keptKeys, addedKeys.map(keyIdOf), comparable) },
    };
    await warnOnProblems(cli, client, policy);
    policies[index] = policy;
    printPolicies(cli, policies);
    const question = `Are you sure you want to update policy ${index} from project ${quote(name)}? [y/N] `;
    if (flags.yes || (await confirmed(cli, question))) await update(cli, client, project, name);
  },
});

/** The id of a key; other texts stay as they are. */
function comparable(key: string): string {
  try {
    return toKeyId(key);
  } catch {
    return key;
  }
}

/** Adds the items that are not there yet. */
function withAdded(
  items: readonly string[],
  added: readonly string[],
  idOf: (item: string) => string,
): string[] {
  const all = [...items];
  for (const item of added) if (!all.some((other) => idOf(other) === item)) all.push(item);
  return all;
}

const policiesCommand = group({
  use: 'policies',
  short: 'Manage git source integrity policies',
  example: `  # List git policies
  argocd proj source-integrity git policies list PROJECT
  
  # Add a new git policy
  argocd proj source-integrity git policies add PROJECT ...
  
  # Update a git policy
  argocd proj source-integrity git policies update PROJECT POLICY_ID ...
  
  # Delete a git policy
  argocd proj source-integrity git policies delete PROJECT POLICY_ID`,
  flags: {},
  commands: [listCommand, addCommand, deleteCommand, updateCommand],
});

const gitCommand = group({
  use: 'git',
  short: 'Manage policies for Git repositories',
  example: `  # List git policies
  argocd proj source-integrity git policies list PROJECT
  
  # Add a new git policy
  argocd proj source-integrity git policies add PROJECT ...
  
  # Update a git policy
  argocd proj source-integrity git policies update PROJECT POLICY_ID ...
  
  # Delete a git policy
  argocd proj source-integrity git policies delete PROJECT POLICY_ID`,
  flags: {},
  commands: [policiesCommand],
});

/** `argocd proj source-integrity` */
export const sourceIntegrityCommand = group({
  use: 'source-integrity',
  short: 'Manage criteria for source integrity',
  example: `  # List git policies
  argocd proj source-integrity git policies list PROJECT
  
  # Add a new git policy
  argocd proj source-integrity git policies add PROJECT ...
  
  # Update a git policy
  argocd proj source-integrity git policies update PROJECT POLICY_ID ...
  
  # Delete a git policy
  argocd proj source-integrity git policies delete PROJECT POLICY_ID`,
  flags: {},
  commands: [gitCommand],
});
