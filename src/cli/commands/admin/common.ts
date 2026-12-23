/** What the commands for administrators share. */
import { rename, writeFile } from 'node:fs/promises';
import type { Application } from '../../../api/types.ts';
import type { KubeClient, ListOptions, ResourceType } from '../../../cluster/client.ts';
import { ArgoError, withContext, wrapError } from '../../../errors.ts';
import { pathError } from '../../../files.ts';
import { getString, isObject, parseJson, stringifyJson } from '../../../json/index.ts';
import type { KubernetesObject } from '../../../kube/types.ts';
import { APPLICATIONS } from '../../../server/resource-types.ts';
import { Database, kubeObjectSource, SettingsManager } from '../../../settings/index.ts';
import { parseYaml, splitYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import type { KubeAccess } from '../../kube.ts';
import type { Command } from '../../parser/command.ts';

const inCore = (name: string): ResourceType => ({ group: '', version: 'v1', name, namespaced: true });
export const CONFIG_MAPS = inCore('configmaps');
export const SECRETS = inCore('secrets');
export const PODS = inCore('pods');
export const SERVICES = inCore('services');

/** Makes a command that only has other commands. Without one of them it shows its help. */
export function helpGroup(definition: Omit<Command, 'run'>): Command {
  return { ...definition, run: (cli) => cli.exitWithHelp(0) };
}

/** Lists all objects of a kind. */
export async function listObjects(
  client: KubeClient,
  type: ResourceType,
  options: ListOptions,
): Promise<KubernetesObject[]> {
  const objects: KubernetesObject[] = [];
  for await (const { items } of client.listAll(type, options)) objects.push(...items);
  return objects;
}

/** The applications in the namespace of Argo CD. */
export async function listApplications(
  cli: Cli,
  { client, namespace }: KubeAccess,
  labelSelector = '',
): Promise<Application[]> {
  const options = { namespace, labelSelector, signal: cli.signal };
  const objects = await withContext(
    'error listing namespaced apps',
    listObjects(client, APPLICATIONS, options),
  );
  // The definition of the kind has a schema, so the API server has checked the types already.
  return objects as object[] as Application[];
}

/** Reads the settings, clusters and repositories of Argo CD. Closed at the end of the command. */
export async function openDatabase(
  cli: Cli,
  { client, namespace }: Pick<KubeAccess, 'client' | 'namespace'>,
): Promise<{ settings: SettingsManager; database: Database }> {
  const { log, signal } = cli;
  const source = kubeObjectSource(client, namespace);
  const settings = cli.use(await SettingsManager.open(source, { logger: log, signal }));
  return { settings, database: new Database(settings, {}, log) };
}

/** Reads one object from JSON, which has to say of which kind it is. */
export function readObject(json: string): KubernetesObject {
  const object = parseJson(json);
  if (isObject(object) && getString(object, 'kind') !== '') return object;
  throw new ArgoError(
    'INVALID_ARGUMENT',
    `error unmarshaling JSON: while decoding JSON: Object 'Kind' is missing in '${json}'`,
  );
}

/** Reads one object from YAML. */
export function readYamlObject(content: string): KubernetesObject {
  let value: unknown;
  try {
    value = parseYaml(content);
  } catch (error) {
    throw wrapError('error converting YAML to JSON', error);
  }
  return readObject(stringifyJson(value));
}

/** Reads the objects of a text with YAML documents. */
export function readObjects(text: string): KubernetesObject[] {
  const documents = splitYaml(text);
  try {
    return documents.map(readObject);
  } catch (error) {
    throw wrapError('failed to unmarshal manifest', error);
  }
}

/**
 * Where a command writes its result: to standard output for `-`, or to a file that only the user can read, because the
 * result can have secrets.
 */
export async function writeResult(cli: Cli, file: string, text: string): Promise<void> {
  if (file === '-') cli.print(text);
  else await writeUserFile(cli, file, text, 0o600);
}

/** Writes a file that the user names. */
export async function writeUserFile(cli: Cli, file: string, text: string, mode = 0o644): Promise<void> {
  try {
    await writeFile(cli.path(file), text, { mode });
  } catch (error) {
    throw pathError('open', file, error);
  }
}

/** Replaces the file with the manifest that the command has read. The old one stays as `FILE.back`. */
export async function replaceManifest(cli: Cli, file: string, text: string): Promise<void> {
  if (file === '')
    throw new ArgoError('INVALID_ARGUMENT', "the file path must be specified using flag '--file'");
  const path = cli.path(file);
  try {
    await rename(path, `${path}.back`);
  } catch (error) {
    const { message } = pathError('rename', file, error);
    throw new ArgoError('NOT_FOUND', message.replace(file, `${file} ${file}.back`), { cause: error });
  }
  await writeUserFile(cli, file, text);
}
