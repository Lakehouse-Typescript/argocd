/** `argocd admin proj`: manifests of projects, and changes in many of them. */

import type { ProjectRole } from '../../../api/types.ts';
import type { KubeClient } from '../../../cluster/client.ts';
import { Discovery } from '../../../cluster/discovery.ts';
import { ArgoError, withContext, wrapError } from '../../../errors.ts';
import { matchPath } from '../../../glob/index.ts';
import { cloneJson, getArray } from '../../../json/index.ts';
import { type KubernetesObject, nameOf, toApiVersion } from '../../../kube/types.ts';
import { PROJECTS } from '../../../server/resource-types.ts';
import type { Cli } from '../../cli.ts';
import { showDifference } from '../../editor.ts';
import { openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { MANIFEST_EXTENSIONS } from '../../manifest.ts';
import { manifestOf, manifestText, printManifests, yamlOf } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { constructProject, projectFlags } from '../proj/flags.ts';
import { helpGroup, listObjects, readYamlObject, replaceManifest, writeResult } from './common.ts';

const generateCommand = command({
  use: 'generate-spec PROJECT',
  short: 'Generate declarative config for a project',
  example: `  # Generate a YAML configuration for a project named "myproject"
  argocd admin proj generate-spec myproject
  
  # Generate a JSON configuration for a project named "anotherproject" and specify an output file
  argocd admin proj generate-spec anotherproject --output json --file config.json
  
  # Generate a YAML configuration for a project named "someproject" and write it back to the input file
  argocd admin proj generate-spec someproject --inline`,
  flags: {
    ...projectFlags,
    file: text({
      short: 'f',
      usage: 'Filename or URL to Kubernetes manifests for the project',
      extensions: MANIFEST_EXTENSIONS,
    }),
    inline: bool({
      short: 'i',
      usage: 'If set then generated resource is written back to the file specified in --file flag',
    }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml', default: 'yaml' }),
  },
  run: async (cli, args, { file, inline, output }) => {
    const project = manifestOf('AppProject', await constructProject(cli, file, args));
    if (inline) await replaceManifest(cli, file, manifestText([project], output));
    else printManifests(cli, [project], output);
  },
});

const POLICY_PARTS = 6;

const updateCommand = command({
  use: 'update-role-policy PROJECT_GLOB MODIFICATION ACTION',
  short:
    'Implement bulk project role update. Useful to back-fill existing project policies or remove obsolete actions.',
  example: `  # Add policy that allows executing any action (action/*) to roles which name matches to *deployer* in all projects  
  argocd admin proj update-role-policy '*' set 'action/*' --role '*deployer*' --resource applications --scope '*' --permission allow

  # Remove policy that which manages running (action/*) from all roles which name matches *deployer* in all projects
  argocd admin proj update-role-policy '*' remove override --role '*deployer*'
`,
  persistentFlags: kubeFlags,
  flags: {
    'dry-run': bool({ usage: 'Dry run', default: true }),
    permission: text({ usage: 'Action permission' }),
    resource: text({ usage: "Resource e.g. 'applications'" }),
    role: text({ usage: "Role name pattern e.g. '*deployer*'", default: '*' }),
    scope: text({ usage: "Resource scope e.g. '*'" }),
  },
  run: async (cli, args, flags) => {
    const [projectGlob, modification, action] = args;
    if (projectGlob === undefined || modification === undefined || action === undefined || args.length > 3)
      return cli.exitWithHelp();
    const { client, namespace } = openKube(cli);
    const permissionOf = permissions(modification, action, flags);
    const objects = await withContext(
      'error listing the projects',
      listObjects(client, PROJECTS, { namespace, signal: cli.signal }),
    );
    for (const project of objects) {
      if (!matches(projectGlob, nameOf(project))) continue;
      const updated = withPolicies(project, flags.role, action, permissionOf(nameOf(project)));
      if (updated !== undefined) await saveProject(cli, client, project, updated, flags['dry-run']);
    }
  },
});

interface Permission {
  readonly resource: string;
  readonly scope: string;
  readonly permission: string;
}

/** Makes the end of a policy for a project; empty when the policy shall be removed. */
function permissions(
  modification: string,
  action: string,
  { resource, scope, permission }: Permission,
): (project: string) => string {
  const missing = (flag: string): ArgoError =>
    new ArgoError('INVALID_ARGUMENT', `flag --${flag} cannot be empty if permission should be set in role`);
  if (modification === 'remove') return () => '';
  if (modification !== 'set')
    throw new ArgoError('INVALID_ARGUMENT', `modification ${modification} is not supported`);
  if (scope === '') throw missing('group');
  if (permission === '') throw missing('permission');
  return (project) => `${resource}, ${action}, ${project}/${scope}, ${permission}`;
}

function matches(pattern: string, name: string): boolean {
  if (pattern === '*') return true;
  try {
    return matchPath(pattern, name);
  } catch {
    return false;
  }
}

/** The project with changed policies of all roles that match, or nothing when none of them does. */
function withPolicies(
  project: KubernetesObject,
  rolePattern: string,
  action: string,
  permission: string,
): KubernetesObject | undefined {
  const updated = cloneJson(project);
  let isChanged = false;
  for (const role of getArray(updated, 'spec', 'roles') as ProjectRole[]) {
    if (!matches(rolePattern, role.name)) continue;
    const policies = role.policies ?? [];
    const index = policies.findIndex((policy) => {
      const parts = policy.split(',');
      return parts.length === POLICY_PARTS && parts[3]?.trim() === action;
    });
    const isFound = index >= 0;
    if (!isFound && permission === '') continue;
    const added = permission === '' ? [] : [`p, proj:${nameOf(project)}:${role.name}, ${permission}`];
    role.policies = policies.toSpliced(isFound ? index : policies.length, isFound ? 1 : 0, ...added);
    isChanged = true;
  }
  return isChanged ? updated : undefined;
}

async function saveProject(
  cli: Cli,
  client: KubeClient,
  project: KubernetesObject,
  updated: KubernetesObject,
  isDryRun: boolean,
): Promise<void> {
  const name = nameOf(project);
  cli.printLine(`===== ${name} ======`);
  await showDifference(cli, name, updated, project);
  if (isDryRun) return;
  const { namespace = '' } = project.metadata ?? {};
  try {
    await client.update(PROJECTS, updated, { namespace, signal: cli.signal });
  } catch (error) {
    throw wrapError('error saving the project: error while updating project', error);
  }
}

const allowListCommand = command({
  use: 'generate-allow-list CLUSTERROLE_PATH PROJ_NAME',
  short: 'Generates project allow list from the specified clusterRole file',
  example: `# Generates project allow list from the specified clusterRole file
argocd admin proj generate-allow-list /path/to/clusterrole.yaml my-project`,
  persistentFlags: kubeFlags,
  flags: {
    out: text({ short: 'o', usage: 'Output to the specified file instead of stdout', default: '-' }),
  },
  run: async (cli, args, { out }) => {
    const [file, name] = args;
    if (file === undefined || name === undefined || args.length > 2) return cli.exitWithHelp();
    const discovery = new Discovery(openKube(cli).client, cli.log);
    const kindOf = await kindFinder(discovery, cli.signal);
    const role = await readClusterRole(cli, file);
    const allowed = getArray(role, 'rules').flatMap((rule) => {
      const [group] = getArray(rule, 'apiGroups');
      const canCreate = getArray(rule, 'verbs').some((verb) => /^create$/i.test(String(verb)));
      if (typeof group !== 'string' || !canCreate) return [];
      return getArray(rule, 'resources').flatMap((resource) => {
        const kind = kindOf(group, String(resource));
        return kind === undefined ? [] : [{ group, kind }];
      });
    });
    const project = manifestOf('AppProject', {
      metadata: { name },
      spec: { namespaceResourceWhitelist: allowed },
      status: {},
    });
    await writeResult(cli, out, yamlOf(project));
  },
});

/** Finds kinds by the names of their resources, in the version that the server prefers if it is there. */
async function kindFinder(
  discovery: Discovery,
  signal: AbortSignal,
): Promise<(group: string, name: string) => string | undefined> {
  const context = 'error while getting server resources';
  const versions = await withContext(context, discovery.groupVersions(signal));
  const problems = versions.flatMap(({ group, version, error }) =>
    error === undefined ? [] : [`${toApiVersion(group, version)}: ${error}`],
  );
  if (problems.length > 0)
    throw new ArgoError(
      'UNAVAILABLE',
      `${context}: unable to retrieve the complete list of server APIs: ${problems.join(', ')}`,
    );
  const sorted = versions.toSorted((a, b) => Number(b.preferred) - Number(a.preferred));
  return (group, name) =>
    sorted
      .filter((list) => list.group === group)
      .flatMap(({ resources }) => resources)
      .find((resource) => resource.name === name)?.kind;
}

async function readClusterRole(cli: Cli, file: string): Promise<KubernetesObject> {
  const content = await withContext('error reading cluster role file', cli.readFile(file));
  try {
    return readYamlObject(content);
  } catch (error) {
    throw wrapError('error unmarshalling cluster role file yaml', error);
  }
}

/** `argocd admin proj` */
export const projCommand = helpGroup({
  use: 'proj',
  short: 'Manage projects configuration',
  flags: {},
  commands: [generateCommand, updateCommand, allowListCommand],
});
