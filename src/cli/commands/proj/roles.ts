/** `argocd proj role`: who may do what in a project. */
import type { AppProject, ProjectRole } from '../../../api/types.ts';
import { stringClaim, userIdentifier } from '../../../auth/index.ts';
import { ArgoError, errorMessage } from '../../../errors.ts';
import { numberError, parseInt64 } from '../../../gotemplate/strconv.ts';
import { RFC3339 } from '../../../gotemplate/time.ts';
import { addGroupToRole, getRoleByName, removeGroupFromRole } from '../../../project/roles.ts';
import { PROJECT_SCOPED_RESOURCES } from '../../../rbac/index.ts';
import { projectPolicyText } from '../../../rbac/project-policy.ts';
import { onlyArgument, takeArguments } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { printResources, typedJson, unknownFormat } from '../../output.ts';
import { command, group } from '../../parser/command.ts';
import { bool, type FlagValues, text } from '../../parser/flags.ts';
import { claimsOf } from '../../session.ts';
import { localTime, parseSeconds, relativeTime } from '../../time.ts';
import { openProject, projectService, updateProject } from './common.ts';

const policyFlags = {
  action: text({
    short: 'a',
    usage: 'Action to grant/deny permission on (e.g. get, create, list, update, delete)',
  }),
  object: text({
    short: 'o',
    usage:
      "Object within the project to grant/deny access.  Use '*' for a wildcard. Will want access to '<project>/<object>'",
  }),
  permission: text({
    short: 'p',
    usage: "Whether to allow or deny access to object with the action.  This can only be 'allow' or 'deny'",
    default: 'allow',
  }),
  resource: text({
    short: 'r',
    usage: "Resource e.g. 'applications', 'applicationsets', 'logs', 'exec', etc.",
    default: 'applications',
  }),
};

/** The policy that the flags describe. */
function policyOf(project: AppProject, role: string, flags: FlagValues<typeof policyFlags>): string {
  const { resource, action, object, permission } = flags;
  const { name } = project.metadata;
  return `p, proj:${name}:${role}, ${resource}, ${action}, ${name}/${object}, ${permission}`;
}

const addPolicyCommand = command({
  use: 'add-policy PROJECT ROLE-NAME',
  short: 'Add a policy to a project role',
  example: `# Before adding new policy
$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (3 hours ago)  <none>

# Add a new policy to allow update to the project
$ argocd proj role add-policy test-project test-role -a update -p allow -o project

# Policy should be updated
$  argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
p, proj:test-project:test-role, applications, update, test-project/project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (3 hours ago)  <none>

# Add a new policy to allow get logs to the project
$ argocd proj role add-policy test-project test-role -a get -p allow -o project -r logs

# Policy should be updated
$  argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
p, proj:test-project:test-role, applications, update, test-project/project, allow
p, proj:test-project:test-role, logs, get, test-project/project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (3 hours ago)  <none>
`,
  flags: {
    ...policyFlags,
  },
  run: async (cli, args, flags) => {
    if (!PROJECT_SCOPED_RESOURCES.has(flags.resource)) cli.exitWithHelp();
    const [projectName, roleName] = takeArguments(cli, args, 2);
    const { client, project } = await openProject(cli, projectName);
    const role = getRoleByName(project, roleName);
    role.policies = [...(role.policies ?? []), policyOf(project, roleName, flags)];
    await updateProject(cli, client, project);
  },
});

const removePolicyCommand = command({
  use: 'remove-policy PROJECT ROLE-NAME',
  short: 'Remove a policy from a role within a project',
  example: `List the policy of the test-role before removing a policy
$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
p, proj:test-project:test-role, applications, update, test-project/project, allow
p, proj:test-project:test-role, logs, get, test-project/project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (3 hours ago)  <none>

# Remove the policy to allow update to objects
$ argocd proj role remove-policy test-project test-role -a update -p allow -o project

# The role should be removed now.
$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
p, proj:test-project:test-role, logs, get, test-project/project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (4 hours ago)  <none>


# Remove the logs read policy
$ argocd proj role remove-policy test-project test-role -a get -p allow -o project -r logs

# The role should be removed now.
$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
JWT Tokens:
ID          ISSUED-AT                                EXPIRES-AT
1696759698  2023-10-08T11:08:18+01:00 (4 hours ago)  <none>
`,
  flags: {
    ...policyFlags,
  },
  run: async (cli, args, flags) => {
    if (!PROJECT_SCOPED_RESOURCES.has(flags.resource)) cli.exitWithHelp();
    const [projectName, roleName] = takeArguments(cli, args, 2);
    const { client, project } = await openProject(cli, projectName);
    const role = getRoleByName(project, roleName);
    const policy = policyOf(project, roleName, flags);
    const policies = role.policies ?? [];
    if (!policies.includes(policy)) return;
    role.policies = withoutItem(policies, policies.indexOf(policy));
    if (await cli.confirm(`Are you sure you want to delete '${policy}' policy? [y/n]`))
      await updateProject(cli, client, project);
    else cli.printLine(`The command to delete policy '${policy}' was cancelled.`);
  },
});

/** Like in the original, the last item takes the place of the one that is removed. */
function withoutItem<T>(items: readonly T[], index: number): T[] {
  const rest = items.slice(0, -1);
  const last = items.at(-1);
  return last === undefined || index >= rest.length ? rest : rest.with(index, last);
}

const findRole = (project: AppProject, name: string): ProjectRole | undefined =>
  project.spec.roles?.find((role) => role.name === name);

const createCommand = command({
  use: 'create PROJECT ROLE-NAME',
  short: 'Create a project role',
  example: `  # Create a project role in the "my-project" project with the name "my-role".
  argocd proj role create my-project my-role --description "My project role description"`,
  flags: {
    description: text({ usage: 'Project description' }),
  },
  run: async (cli, args, { description }) => {
    const [projectName, name] = takeArguments(cli, args, 2);
    const { client, project } = await openProject(cli, projectName);
    if (findRole(project, name) !== undefined) {
      cli.printLine(`Role '${name}' already exists`);
      return;
    }
    project.spec.roles = [...(project.spec.roles ?? []), { name, description }];
    await updateProject(cli, client, project);
    cli.printLine(`Role '${name}' created`);
  },
});

const deleteCommand = command({
  use: 'delete PROJECT ROLE-NAME',
  short: 'Delete a project role',
  example: '$ argocd proj role delete test-project test-role',
  flags: {},
  run: async (cli, args) => {
    const [projectName, name] = takeArguments(cli, args, 2);
    const { client, project } = await openProject(cli, projectName);
    const roles = project.spec.roles ?? [];
    const index = roles.findIndex((role) => role.name === name);
    if (index < 0) {
      cli.printLine(`Role '${name}' does not exist in project`);
      return;
    }
    project.spec.roles = withoutItem(roles, index);
    if (!(await cli.confirm(`Are you sure you want to delete '${name}' role? [y/n]`))) {
      cli.printLine(`The command to delete role '${name}' was cancelled.`);
      return;
    }
    await updateProject(cli, client, project);
    cli.printLine(`Role '${name}' deleted`);
  },
});

const tokenTime = (cli: Cli, seconds: number): string =>
  seconds > 0 ? localTime(new Date(seconds * 1000), cli.env).format(RFC3339) : 'Never';

const createTokenCommand = command({
  use: 'create-token PROJECT ROLE-NAME',
  aliases: ['token-create'],
  short: 'Create a project token',
  example: `$ argocd proj role create-token test-project test-role
Create token succeeded for proj:test-project:test-role.
  ID: f316c466-40bd-4cfd-8a8c-1392e92255d4
  Issued At: 2023-10-08T15:21:40+01:00
  Expires At: Never
  Token: xxx
`,
  flags: {
    'expires-in': text({
      short: 'e',
      usage: 'Duration before the token will expire, e.g. "12h", "7d". (Default: No expiration)',
    }),
    id: text({ short: 'i', usage: 'Token unique identifier. (Default: Random UUID)' }),
    'token-only': bool({ short: 't', usage: 'Output token only - for use in scripts.' }),
  },
  run: async (cli, args, flags) => {
    const [project, role] = takeArguments(cli, args, 2);
    const service = projectService(await cli.connect());
    const expiresIn = parseSeconds(flags['expires-in'] || '0s');
    const request = { project, role, expiresIn, id: flags.id };
    const { token = '' } = await service.createToken(request, { signal: cli.signal });
    const claims = tokenClaims(token);
    if (flags['token-only']) {
      cli.printLine(token);
      return;
    }
    cli.printLine(`Create token succeeded for ${userIdentifier(claims)}.`);
    cli.printLine(`  ID: ${stringClaim(claims, 'jti')}`);
    cli.printLine(`  Issued At: ${tokenTime(cli, Number(claims.iat ?? 0))}`);
    cli.printLine(`  Expires At: ${tokenTime(cli, Number(claims.exp ?? 0))}`);
    cli.printLine(`  Token: ${token}`);
  },
});

function tokenClaims(token: string): ReturnType<typeof claimsOf> {
  try {
    return claimsOf(token);
  } catch (error) {
    throw new ArgoError('INTERNAL', `received malformed token ${errorMessage(error)}`);
  }
}

const listTokensCommand = command({
  use: 'list-tokens PROJECT ROLE-NAME',
  aliases: ['list-token', 'token-list'],
  short: 'List tokens for a given role.',
  example: `$ argocd proj role list-tokens test-project test-role
ID                                      ISSUED AT                    EXPIRES AT
f316c466-40bd-4cfd-8a8c-1392e92255d4    2023-10-08T15:21:40+01:00    Never
fa9d3517-c52d-434c-9bff-215b38508842    2023-10-08T11:08:18+01:00    Never
`,
  flags: {
    unixtime: bool({
      short: 'u',
      usage: 'Print timestamps as Unix time instead of converting. Useful for piping into delete-token.',
    }),
  },
  run: async (cli, args, { unixtime }) => {
    const [projectName, roleName] = takeArguments(cli, args, 2);
    const { project } = await openProject(cli, projectName);
    const tokens = getRoleByName(project, roleName).jwtTokens ?? [];
    if (tokens.length === 0) {
      cli.printLine(`No tokens for ${projectName}.${roleName}`);
      return;
    }
    const format = (seconds: number): string => (unixtime ? String(seconds) : tokenTime(cli, seconds));
    const rows = tokens.map(({ id = '', iat = 0, exp = 0 }) => `${id}\t${format(iat)}\t${format(exp)}`);
    cli.printTable(['ID\tISSUED AT\tEXPIRES AT', ...rows], { padding: 4 });
  },
});

const deleteTokenCommand = command({
  use: 'delete-token PROJECT ROLE-NAME ISSUED-AT',
  aliases: ['token-delete', 'remove-token'],
  short: 'Delete a project token',
  example: `#Create project test-project
$ argocd proj create test-project

# Create a role associated with test-project
$ argocd proj role create test-project test-role
Role 'test-role' created

# Create test-role associated with test-project
$ argocd proj role create-token test-project test-role
Create token succeeded for proj:test-project:test-role.
  ID: c312450e-12e1-4e0d-9f65-fac9cb027b32
  Issued At: 2023-10-08T13:58:57+01:00
  Expires At: Never
  Token: xxx

# Get test-role id to input into the delete-token command below
$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
JWT Tokens:
ID          ISSUED-AT                                  EXPIRES-AT
1696769937  2023-10-08T13:58:57+01:00 (6 minutes ago)  <none>

$ argocd proj role delete-token test-project test-role 1696769937
`,
  flags: {},
  run: async (cli, args) => {
    const [project, role, text] = takeArguments(cli, args, 3);
    const { value: iat, error } = parseInt64(text, 10);
    if (error !== undefined) throw new ArgoError('INVALID_ARGUMENT', numberError('ParseInt', text, error));
    const service = projectService(await cli.connect());
    if (await cli.confirm(`Are you sure you want to delete '${text}' project token? [y/n]`))
      await service.deleteToken({ project, role, iat: Number(iat) }, { signal: cli.signal });
    else cli.printLine(`The command to delete project token '${text}' was cancelled.`);
  },
});

const listCommand = command({
  use: 'list PROJECT',
  short: 'List all the roles in a project',
  example: `  # This command will list all the roles in argocd-project in a default table format.
  argocd proj role list PROJECT
  
  # List the roles in the project in formats like json, yaml, wide, or name.
  argocd proj role list PROJECT --output json`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|name', default: 'wide' }),
  },
  run: async (cli, args, { output }) => {
    const { project } = await openProject(cli, onlyArgument(cli, args));
    const roles = project.spec.roles ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        roles.map((role) => typedJson('v1alpha1.ProjectRole', role)),
        output,
      );
    else if (output === 'name') for (const { name } of roles) cli.printLine(name);
    else if (output === 'wide' || output === '')
      cli.printTable([
        'ROLE-NAME\tDESCRIPTION',
        ...roles.map(({ name, description = '' }) => `${name}\t${description}`),
      ]);
    else throw unknownFormat(output);
  },
});

const getCommand = command({
  use: 'get PROJECT ROLE-NAME',
  short: 'Get the details of a specific role',
  example: `$ argocd proj role get test-project test-role
Role Name:     test-role
Description:
Policies:
p, proj:test-project:test-role, projects, get, test-project, allow
JWT Tokens:
ID          ISSUED-AT                                  EXPIRES-AT
1696774900  2023-10-08T15:21:40+01:00 (4 minutes ago)  <none>
1696759698  2023-10-08T11:08:18+01:00 (4 hours ago)    <none>
`,
  flags: {},
  run: async (cli, args) => {
    const [projectName, name] = takeArguments(cli, args, 2);
    const { project } = await openProject(cli, projectName);
    const { description = '', groups } = getRoleByName(project, name);
    cli.printLine(`Role Name:     ${name}`);
    cli.printLine(`Description:   ${description}`);
    cli.printLine('Policies:');
    cli.printLine(projectPolicyText(project));
    cli.printLine('Groups:');
    if (groups?.length) for (const item of groups) cli.printLine(`  - ${item}`);
    else cli.printLine('<none>');
    cli.printLine('JWT Tokens:');
    const time = (seconds: number): string => {
      const date = new Date(seconds * 1000);
      return `${localTime(date, cli.env).format(RFC3339)} (${relativeTime(date)})`;
    };
    const tokens = new Map(Object.entries(project.status?.jwtTokensByRole ?? {})).get(name)?.items ?? [];
    const rows = tokens.map(
      ({ iat = 0, exp = 0 }) => `${iat}\t${time(iat)}\t${exp > 0 ? time(exp) : '<none>'}`,
    );
    cli.printTable(['ID\tISSUED-AT\tEXPIRES-AT', ...rows]);
  },
});

const addGroupCommand = command({
  use: 'add-group PROJECT ROLE-NAME GROUP-CLAIM',
  short: 'Add a group claim to a project role',
  flags: {},
  run: async (cli, args) => {
    const [projectName, role, name] = takeArguments(cli, args, 3);
    const { client, project } = await openProject(cli, projectName);
    const changed = addGroupToRole(project, role, name);
    if (changed === project) {
      cli.printLine(`Group '${name}' already present in role '${role}'`);
      return;
    }
    await updateProject(cli, client, changed);
    cli.printLine(`Group '${name}' added to role '${role}'`);
  },
});

const removeGroupCommand = command({
  use: 'remove-group PROJECT ROLE-NAME GROUP-CLAIM',
  short: 'Remove a group claim from a role within a project',
  flags: {},
  run: async (cli, args) => {
    const [projectName, role, name] = takeArguments(cli, args, 3);
    const { client, project } = await openProject(cli, projectName);
    const changed = removeGroupFromRole(project, role, name);
    if (changed === project) {
      cli.printLine(`Group '${name}' not present in role '${role}'`);
      return;
    }
    if (!(await cli.confirm(`Are you sure you want to remove '${name}' group from role '${role}'? [y/n]`))) {
      cli.printLine(`The command to remove group '${name}' from role '${role}' was cancelled.`);
      return;
    }
    await updateProject(cli, client, changed);
    cli.printLine(`Group '${name}' removed from role '${role}'`);
  },
});

/** `argocd proj role` */
export const roleCommand = group({
  use: 'role',
  short: "Manage a project's roles",
  commands: [
    listCommand,
    getCommand,
    createCommand,
    deleteCommand,
    createTokenCommand,
    listTokensCommand,
    deleteTokenCommand,
    addPolicyCommand,
    removePolicyCommand,
    addGroupCommand,
    removeGroupCommand,
  ],
});
