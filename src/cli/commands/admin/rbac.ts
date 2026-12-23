/** `argocd admin settings rbac`: checks access policies and tries them. */
import { errorMessage } from '../../../errors.ts';
import { quote } from '../../../gotemplate/strconv.ts';
import {
  type AccessRequest,
  BUILTIN_POLICY,
  Enforcer,
  PROJECT_SCOPED_RESOURCES,
  policyCsv,
  projectRoleOf,
  validatePolicy,
} from '../../../rbac/index.ts';
import { decodeYaml, mapOf, struct, text as textShape } from '../../../settings/go-decode.ts';
import { configMapData } from '../../../settings/objects.ts';
import type { Cli } from '../../cli.ts';
import { Exit } from '../../exit.ts';
import { openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { CONFIG_MAPS, helpGroup } from './common.ts';

/** Other names for resources that users may give. */
const OTHER_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    accounts: ['account'],
    applications: ['app', 'apps', 'application'],
    certificates: ['cert', 'certs', 'certificate'],
    clusters: ['cluster'],
    extensions: ['extension'],
    gpgkeys: ['gpgkey', 'key'],
    logs: ['log'],
    projects: ['proj', 'projs', 'project'],
    repositories: ['repo', 'repos', 'repository'],
  }).flatMap(([resource, names]) => names.map((name) => [name, resource] as const)),
);

const CHANGE_ACTIONS = ['create', 'get', 'update', 'delete'];
const KEY_ACTIONS = ['create', 'get', 'delete'];

/** What can be done with a resource. */
const VALID_ACTIONS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    accounts: ['create', 'update'],
    applications: [...CHANGE_ACTIONS, 'action', 'override', 'sync', 'rollback'],
    applicationsets: CHANGE_ACTIONS,
    certificates: KEY_ACTIONS,
    clusters: CHANGE_ACTIONS,
    extensions: ['invoke'],
    gpgkeys: KEY_ACTIONS,
    logs: ['get'],
    exec: ['create'],
    projects: CHANGE_ACTIONS,
    repositories: CHANGE_ACTIONS,
    'write-repositories': CHANGE_ACTIONS,
  }),
);

/** Actions on applications that can name a resource, as in `delete/apps/Deployment/…`. */
const ACTIONS_WITH_PATH = ['update', 'delete', 'action'];

/** What a ConfigMap with policies says. */
interface PolicySettings {
  readonly policy: string;
  readonly defaultRole: string;
  readonly matchMode: string;
}

function policySettings(data: ReadonlyMap<string, string>): PolicySettings {
  return {
    policy: policyCsv(Object.fromEntries(data)),
    defaultRole: data.get('policy.default') ?? '',
    matchMode: data.get('policy.matchMode') ?? '',
  };
}

const CONFIG_MAP = struct('v1.ConfigMap', { data: mapOf(textShape) });

/** Reads a file with a ConfigMap or only with the lines of a policy. */
async function policyFromFile(cli: Cli, file: string): Promise<PolicySettings> {
  let content: string;
  try {
    content = await cli.readFile(file);
  } catch (error) {
    return cli.fatal(`error opening policy file: ${errorMessage(error)}`);
  }
  try {
    return policySettings(decodeYaml(content, CONFIG_MAP)?.data ?? new Map());
  } catch {
    return { policy: content, defaultRole: '', matchMode: '' };
  }
}

async function policyFromCluster(cli: Cli, problem: string): Promise<PolicySettings> {
  let access: ReturnType<typeof openKube>;
  try {
    access = openKube(cli);
  } catch (error) {
    return cli.fatal(`${problem}: ${errorMessage(error)}`);
  }
  const { client, namespace } = access;
  try {
    const options = { namespace, signal: cli.signal };
    return policySettings(configMapData(await client.get(CONFIG_MAPS, 'argocd-rbac-cm', options)));
  } catch (error) {
    return cli.fatal(`could not get configmap: ${errorMessage(error)}`);
  }
}

/** Reads the policy from the place that the user has chosen; there has to be exactly one. */
function readPolicy(
  cli: Cli,
  { 'policy-file': file, namespace }: { readonly 'policy-file': string; readonly namespace: string },
  problem: string,
): Promise<PolicySettings> {
  if ((file === '') === (namespace === '')) {
    cli.showHelp();
    cli.fatal('please provide exactly one of --policy-file or --namespace');
  }
  return file === '' ? policyFromCluster(cli, problem) : policyFromFile(cli, file);
}

const canCommand = command({
  use: 'can ROLE/SUBJECT ACTION RESOURCE [SUB-RESOURCE]',
  short: 'Check RBAC permissions for a role or subject',
  long: `
Check whether a given role or subject has appropriate RBAC permissions to do
something.
`,
  example: `
# Check whether role some:role has permissions to create an application in the
# 'default' project, using a local policy.csv file
argocd admin settings rbac can some:role create application 'default/app' --policy-file policy.csv

# Policy file can also be K8s config map with data keys like argocd-rbac-cm,
# i.e. 'policy.csv' and (optionally) 'policy.default'
argocd admin settings rbac can some:role create application 'default/app' --policy-file argocd-rbac-cm.yaml

# If --policy-file is not given, the ConfigMap 'argocd-rbac-cm' from K8s is
# used. You need to specify the argocd namespace, and make sure that your
# current Kubernetes context is pointing to the cluster Argo CD is running in
argocd admin settings rbac can some:role create application 'default/app' --namespace argocd

# You can override a possibly configured default role
argocd admin settings rbac can someuser create application 'default/app' --default-role role:readonly

`,
  persistentFlags: kubeFlags,
  flags: {
    'default-role': text({ usage: 'name of the default role to use' }),
    'policy-file': text({ usage: 'path to the policy file to use' }),
    quiet: bool({ short: 'q', usage: 'quiet mode - do not print results to stdout' }),
    strict: bool({ usage: 'whether to perform strict check on action and resource names', default: true }),
    'use-builtin-policy': bool({ usage: 'whether to also use builtin-policy', default: true }),
  },
  run: async (cli, args, flags) => {
    const [subject, action, resourceName, name = ''] = args;
    if (subject === undefined || action === undefined || resourceName === undefined || args.length > 4)
      return cli.exitWithHelp();
    const { namespace } = cli.valuesOf(kubeFlags);
    const settings = await readPolicy(cli, { ...flags, namespace }, 'could not create k8s client');
    if (flags.quiet) cli.log.setLevel('error');

    const enforcer = new Enforcer({ logger: cli.log });
    enforcer.setDefaultRole(flags['default-role'] || settings.defaultRole);
    enforcer.setMatchMode(settings.matchMode);
    if (flags['use-builtin-policy']) enforcer.setBuiltinPolicy(BUILTIN_POLICY);
    if (settings.policy !== '') setUserPolicy(cli, enforcer, settings.policy);

    const resource = OTHER_NAMES.get(resourceName) ?? resourceName;
    if (flags.strict) checkRequest(cli, resource, action);
    const isInProject = PROJECT_SCOPED_RESOURCES.has(resource) || resource === 'write-repositories';
    const object = isInProject && (name === '' || name === '*') ? '*/*' : name;
    const isAllowed = enforcer.enforce(subject, resource, action, object);
    if (isAllowed) warnAboutGroup(cli, enforcer, subject, [resource, action, object]);
    if (!flags.quiet) cli.printLine(isAllowed ? 'Yes' : 'No');
    throw new Exit(isAllowed ? 0 : 1);
  },
});

function setUserPolicy(cli: Cli, enforcer: Enforcer, policy: string): void {
  try {
    validatePolicy(policy, cli.log);
    enforcer.setUserPolicy(policy);
  } catch (error) {
    cli.fatal(`invalid user policy: ${errorMessage(error)}`);
  }
}

function checkRequest(cli: Cli, resource: string, action: string): void {
  const refuse = (problem: string): never => cli.fatal(`error in RBAC request: ${problem}`);
  const actions = VALID_ACTIONS.get(resource) ?? refuse(`'${resource}' is not a valid resource name`);
  const [verb = '', ...path] = action.split('/');
  const isPathValid = resource === 'applications' && ACTIONS_WITH_PATH.includes(verb);
  if (!actions.includes(verb) || (path.length > 0 && !isPathValid))
    refuse(`'${action}' is not a valid action for ${resource}`);
}

/** The server looks only at groups that have a role, so permissions of a group itself have no effect there. */
function warnAboutGroup(cli: Cli, enforcer: Enforcer, subject: string, request: AccessRequest): void {
  const isGroup =
    subject.includes(':') && !subject.startsWith('role:') && projectRoleOf(subject) === undefined;
  const policies = enforcer.policies();
  if (!isGroup || policies.isMember(subject) || !policies.allows(subject, ...request)) return;
  cli.log.warn(
    `subject ${quote(subject)} is a group with a direct 'p,' policy but no 'g, ${subject}, role:...' binding; the API server ignores such grants at runtime, so this permission will NOT take effect. Bind the group to a role instead.`,
  );
}

const validateFlags = {
  // It hides the flag of the same name, so there is no short form.
  namespace: text({ usage: 'namespace to get argo rbac configmap from' }),
  'policy-file': text({ usage: 'path to the policy file to use' }),
};

/** The error itself repeats the whole policy, which the user knows. */
const reasonOf = (error: unknown): string =>
  errorMessage(error instanceof Error && error.cause !== undefined ? error.cause : error);

const validateCommand = command({
  use: 'validate [--policy-file POLICYFILE] [--namespace NAMESPACE]',
  short: 'Validate RBAC policy',
  long: `
Validates an RBAC policy for being syntactically correct. The policy must be
a local file or a K8s ConfigMap in the provided namespace, and in either CSV or K8s ConfigMap format.
`,
  example: `
# Check whether a given policy file is valid using a local policy.csv file.
argocd admin settings rbac validate --policy-file policy.csv

# Policy file can also be K8s config map with data keys like argocd-rbac-cm,
# i.e. 'policy.csv' and (optionally) 'policy.default'
argocd admin settings rbac validate --policy-file argocd-rbac-cm.yaml

# If --policy-file is not given, and instead --namespace is giventhe ConfigMap 'argocd-rbac-cm'
# from K8s is used.
argocd admin settings rbac validate --namespace argocd

# Either --policy-file or --namespace must be given.
`,
  persistentFlags: kubeFlags,
  flags: validateFlags,
  run: async (cli, args, flags) => {
    if (args.length > 0) {
      cli.showHelp();
      cli.fatal('too many arguments');
    }
    const { policy } = await readPolicy(cli, flags, 'could not get config to create k8s client');
    if (policy === '') cli.fatal('Policy is empty or could not be loaded.');
    try {
      validatePolicy(policy, cli.log);
    } catch (error) {
      cli.printLine(`Policy is invalid: ${reasonOf(error)}`);
      throw new Exit(1);
    }
    cli.printLine('Policy is valid.');
  },
});

/** `argocd admin settings rbac` */
export const rbacCommand = helpGroup({
  use: 'rbac',
  short: 'Validate and test RBAC configuration',
  flags: {},
  commands: [canCommand, validateCommand],
});
