/** The flags that describe a project. */
import type {
  ApplicationDestination,
  ApplicationDestinationServiceAccount,
  AppProject,
  AppProjectSpec,
  ClusterResourceRestrictionItem,
} from '../../../api/types.ts';
import { ArgoError, errorMessage, wrapError } from '../../../errors.ts';
import { toKeyId } from '../../../git/gpg.ts';
import type { Cli } from '../../cli.ts';
import { parseManifest } from '../../manifest.ts';
import { bool, text, textList, texts } from '../../parser/flags.ts';
import { readFileOrUrl, readInput } from '../../remote-file.ts';

/** The flags that describe a project. */
export const projectFlags = {
  'allow-cluster-resource': texts({
    usage:
      'List of allowed cluster level resources, optionally with group and name (e.g. ClusterRole, apiextensions.k8s.io/CustomResourceDefinition, /Namespace/team1-*)',
  }),
  'allow-namespaced-resource': texts({ usage: 'List of allowed namespaced resources' }),
  'deny-cluster-resource': texts({
    usage:
      'List of denied cluster level resources, optionally with group and name (e.g. ClusterRole, apiextensions.k8s.io/CustomResourceDefinition, /Namespace/kube-*)',
  }),
  'deny-namespaced-resource': texts({ usage: 'List of denied namespaced resources' }),
  description: text({ usage: 'Project description' }),
  dest: texts({
    short: 'd',
    usage: 'Permitted destination server and namespace (e.g. https://192.168.99.100:8443,default)',
  }),
  'dest-service-accounts': texts({
    usage:
      'Destination server, namespace and target service account (e.g. https://192.168.99.100:8443,default,default-sa)',
  }),
  'orphaned-resources': bool({ usage: 'Enables orphaned resources monitoring' }),
  'orphaned-resources-warn': bool({
    usage: 'Specifies if applications should have a warning condition when orphaned resources detected',
  }),
  'signature-keys': textList({ usage: 'GnuPG public key IDs for commit signature verification' }),
  'source-namespaces': textList({ usage: 'List of source namespaces for applications' }),
  src: texts({ short: 's', usage: 'Permitted source repository URL' }),
};

type GroupKind = Pick<ClusterResourceRestrictionItem, 'group' | 'kind'>;

/** Reads `KIND` and `GROUP/KIND`. Others do not count, as in the original. */
const groupKinds = (values: readonly string[]): GroupKind[] =>
  values.flatMap((value) => {
    const [first = '', second, ...more] = value.split('/');
    if (more.length > 0) return [];
    return second === undefined ? { group: '', kind: first } : { group: first, kind: second };
  });

/** Reads `KIND`, `GROUP/KIND` and `GROUP/KIND/NAME`. */
const clusterResources = (values: readonly string[]): ClusterResourceRestrictionItem[] =>
  values.flatMap((value): ClusterResourceRestrictionItem[] => {
    const [group = '', kind = '', name = '', ...more] = value.split('/');
    if (!value.includes('/')) return [{ group: '', kind: value }];
    return more.length > 0 ? [] : [{ group, kind, name }];
  });

function destinations(cli: Cli, values: readonly string[]): ApplicationDestination[] {
  return values.map((value) => {
    const [server, namespace, ...more] = value.split(',');
    if (server === undefined || namespace === undefined || more.length > 0)
      return cli.fatal(`Expected destination of the form: server,namespace. Received: ${value}`);
    return { server, namespace };
  });
}

function serviceAccounts(cli: Cli, values: readonly string[]): ApplicationDestinationServiceAccount[] {
  return values.map((value) => {
    const [server, namespace, defaultServiceAccount, ...more] = value.split(',');
    if (
      server === undefined ||
      namespace === undefined ||
      defaultServiceAccount === undefined ||
      more.length > 0
    )
      return cli.fatal(
        `Expected destination service account of the form: server,namespace, defaultServiceAccount. Received: ${value}`,
      );
    return { server, namespace, defaultServiceAccount };
  });
}

/** Reads the id of a GnuPG key or its fingerprint. */
export function keyIdOf(cli: Cli, text: string): string {
  try {
    return toKeyId(text);
  } catch (error) {
    return cli.fatal(errorMessage(error));
  }
}

/** Changes a project as the flags on the command line say. */
export function applyProjectFlags(cli: Cli, spec: AppProjectSpec): void {
  const options = cli.valuesOf(projectFlags);
  if (cli.isSet('description')) spec.description = options.description;
  if (cli.isSet('dest')) spec.destinations = destinations(cli, options.dest);
  if (cli.isSet('dest-service-accounts'))
    spec.destinationServiceAccounts = serviceAccounts(cli, options['dest-service-accounts']);
  if (cli.isSet('src')) spec.sourceRepos = options.src;
  if (cli.isSet('signature-keys')) {
    cli.log.warn(
      'Warning: --signature-keys option is deprecated. Configure Source Integrity instead with: argocd proj source-integrity git policies ...',
    );
    spec.signatureKeys = options['signature-keys'].map((key) => ({ keyID: keyIdOf(cli, key) }));
  }
  if (cli.isSet('allow-cluster-resource'))
    spec.clusterResourceWhitelist = clusterResources(options['allow-cluster-resource']);
  if (cli.isSet('deny-cluster-resource'))
    spec.clusterResourceBlacklist = clusterResources(options['deny-cluster-resource']);
  if (cli.isSet('allow-namespaced-resource'))
    spec.namespaceResourceWhitelist = groupKinds(options['allow-namespaced-resource']);
  if (cli.isSet('deny-namespaced-resource'))
    spec.namespaceResourceBlacklist = groupKinds(options['deny-namespaced-resource']);
  if (cli.isSet('source-namespaces')) spec.sourceNamespaces = options['source-namespaces'];
  applyOrphanedFlags(cli, spec);
}

/** Either flag turns the monitoring on, except `--orphaned-resources=false` alone. */
function applyOrphanedFlags(cli: Cli, spec: AppProjectSpec): void {
  const { 'orphaned-resources': isEnabled, 'orphaned-resources-warn': warn } = cli.valuesOf(projectFlags);
  const hasWarn = cli.isSet('orphaned-resources-warn');
  if (isEnabled || hasWarn) spec.orphanedResources = hasWarn ? { warn } : {};
  else if (cli.isSet('orphaned-resources')) delete spec.orphanedResources;
}

/** Makes a project from a file, a URL or standard input, or only from the flags. */
export async function constructProject(cli: Cli, file: string, args: readonly string[]): Promise<AppProject> {
  const project = file === '' ? projectNamed(args[0] ?? cli.exitWithHelp()) : await readProject(cli, file);
  const { name = '' } = project.metadata;
  if (file !== '' && file !== '-' && args.length === 1 && args[0] !== name)
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `project name '${args[0]}' does not match project spec metadata.name '${name}'`,
    );
  applyProjectFlags(cli, project.spec);
  return project;
}

const projectNamed = (name: string): AppProject => ({ metadata: { name }, spec: {} });

async function readProject(cli: Cli, file: string): Promise<AppProject> {
  try {
    const text = file === '-' ? await readInput(cli) : await readFileOrUrl(cli, file);
    return parseManifest('v1alpha1.AppProject', text);
  } catch (error) {
    const place = file === '-' ? 'unable to read manifest from stdin' : 'error reading proj from uri';
    throw wrapError(place, error);
  }
}
