/** `argocd app get-resource`: live objects, or some of their fields. */
import type { ResourceNode } from '../../../api/types.ts';
import {
  deletePath,
  getPath,
  isObject,
  type JsonObject,
  parseJsonObject,
  setPath,
  sortedKeys,
  stringifyJsonIndented,
} from '../../../json/index.ts';
import { nameOf } from '../../../kube/types.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { stringifyIndentedYaml } from '../../indented-yaml.ts';
import { command } from '../../parser/command.ts';
import { bool, text, textList } from '../../parser/flags.ts';
import { appNameOf, appService } from './common.ts';

/** `argocd app get-resource` */
export const getResourceCommand = command({
  use: 'get-resource APPNAME',
  short:
    'Get details about the live Kubernetes manifests of a resource in an application. The filter-fields flag can be used to only display fields you want to see.',
  example: `
  # Get a specific resource, Pod my-app-pod, in 'my-app' by name in wide format
    argocd app get-resource my-app --kind Pod --resource-name my-app-pod

  # Get a specific resource, Pod my-app-pod, in 'my-app' by name in yaml format
    argocd app get-resource my-app --kind Pod --resource-name my-app-pod -o yaml

  # Get a specific resource, Pod my-app-pod, in 'my-app' by name in json format
    argocd app get-resource my-app --kind Pod --resource-name my-app-pod -o json

  # Get details about all Pods in the application
    argocd app get-resource my-app --kind Pod

  # Get a specific resource with managed fields, Pod my-app-pod, in 'my-app' by name in wide format
    argocd app get-resource my-app --kind Pod --resource-name my-app-pod --show-managed-fields

  # Get the details of a specific field in a resource in 'my-app' in the wide format
    argocd app get-resource my-app --kind Pod --filter-fields status.podIP

  # Get the details of multiple specific fields in a specific resource in 'my-app' in the wide format
    argocd app get-resource my-app --kind Pod --resource-name my-app-pod --filter-fields status.podIP,status.hostIP`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    'filter-fields': textList({
      usage: 'A comma separated list of fields to display, if not provided will output the entire manifest',
    }),
    group: text({ usage: 'Group' }),
    kind: text({ usage: 'Kind of resource [REQUIRED]', isRequired: true }),
    output: text({ short: 'o', usage: 'Format of the output, wide, yaml, or json', default: 'wide' }),
    project: text({ usage: 'Project of resource' }),
    'resource-name': text({
      usage: 'Name of resource, if none is included will output details of all resources with specified kind',
    }),
    'show-managed-fields': bool({ usage: 'Show managed fields in the output manifest' }),
  },
  run: async (cli, args, flags) => {
    const app = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const { kind: wantedKind, group: wantedGroup, 'resource-name': wantedName, project, output } = flags;
    const service = appService(await cli.connect());
    const query = { applicationName: app.name, appNamespace: app.appNamespace };
    const { nodes = [] } = await service.resourceTree(query, { signal: cli.signal });
    const isWanted = ({ group = '', kind = '', name = '' }: ResourceNode): boolean =>
      kind === wantedKind &&
      (wantedName === '' || name === wantedName) &&
      (wantedGroup === '' || group === wantedGroup);
    const objects: JsonObject[] = [];
    for (const { group = '', kind = '', namespace = '', name = '', version = '' } of nodes.filter(isWanted)) {
      const request = { ...app, group, kind, namespace, project, resourceName: name, version };
      const { manifest = '' } = await service.getResource(request, { signal: cli.signal });
      const object = parseJsonObject(manifest);
      if (!flags['show-managed-fields']) deletePath(object, 'metadata', 'managedFields');
      const fields = flags['filter-fields'];
      objects.push(fields.length === 0 ? object : onlyFields(object, fields));
    }
    // Before the table is made, because that takes the names out.
    const names = objects.map(nameOf);
    if (output === 'json' || output === 'yaml') printObjects(cli, objects, output);
    else printFields(cli, objects, wantedName === '', flags['filter-fields'].length > 0);
    cli.log.info(`Resources '${names.join(', ')}' fetched`);
  },
});

function printObjects(cli: Cli, objects: readonly JsonObject[], format: 'json' | 'yaml'): void {
  const texts = objects.map((object) =>
    format === 'json' ? stringifyJsonIndented(object, ' ') : stringifyIndentedYaml(object),
  );
  cli.print(texts.map((text) => `${text}\n`).join('---\n'));
}

function printFields(cli: Cli, objects: readonly JsonObject[], hasNames: boolean, isFiltered: boolean): void {
  const rows = objects.flatMap((object) => {
    const name = nameOf(object);
    if (isFiltered) deletePath(object, 'metadata', 'name');
    return fieldRows(object).map(([field, value]) =>
      hasNames ? `${field}\t${name}\t${value}` : `${field}\t${value}`,
    );
  });
  cli.printTable([hasNames ? 'FIELD\tRESOURCE NAME\tVALUE' : 'FIELD\tVALUE', ...rows]);
}

/** The path and the value of every field. */
export function fieldRows(object: JsonObject, parent = ''): [field: string, value: string][] {
  return sortedKeys(object).flatMap((key) => {
    const value = object[key];
    const field = parent + key;
    if (isObject(value)) return fieldRows(value, `${field}.`);
    if (!Array.isArray(value)) return [[field, goText(value)]];
    return value.flatMap((item: unknown, index): [string, string][] =>
      isObject(item) ? fieldRows(item, `${field}[${index}].`) : [[`${field}[${index}]`, goText(item)]],
    );
  });
}

/** What Go prints for a value of JSON. */
function goText(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (Array.isArray(value)) return `[${value.map(goText).join(' ')}]`;
  if (!isObject(value)) return String(value);
  return `map[${sortedKeys(value)
    .map((key) => `${key}:${goText(value[key])}`)
    .join(' ')}]`;
}

/** An object with some fields of another one, and its name. Paths lead into lists as well. */
export function onlyFields(object: JsonObject, paths: readonly string[]): JsonObject {
  let result: JsonObject = {};
  for (const path of paths.map((text) => text.split('.'))) {
    const value = getPath(object, ...path);
    // Quirk of the original: a field inside a list replaces what was found before.
    if (value === undefined) result = insideLists(object, path) ?? {};
    else setPath(result, path, value);
  }
  setPath(result, ['metadata', 'name'], nameOf(object));
  return result;
}

/** Follows a path to the first list, and further in every object there. */
function insideLists(object: JsonObject, path: readonly string[]): JsonObject | undefined {
  for (let length = 1; length <= path.length; length++) {
    const list = getPath(object, ...path.slice(0, length));
    if (!Array.isArray(list)) continue;
    const rest = path.slice(length);
    const objects = list.filter(isObject);
    const direct = objects.flatMap((item) => {
      const value = getPath(item, ...rest);
      return value === undefined ? [] : [atPath(rest, value)];
    });
    const items = direct.length > 0 ? direct : objects.map((item) => insideLists(item, rest) ?? null);
    return atPath(path.slice(0, length), items);
  }
  return undefined;
}

function atPath(path: readonly string[], value: unknown): JsonObject {
  const object: JsonObject = {};
  setPath(object, path, value);
  return object;
}
