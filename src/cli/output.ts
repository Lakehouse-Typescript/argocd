/** Objects as JSON or YAML in the layout of the original. */
import { parseJson, stringifyJson } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { messageType, toJson } from '../rpc/index.ts';
import { secretData } from '../settings/objects.ts';
import { stringifyYaml } from '../yaml/index.ts';
import type { Cli } from './cli.ts';
import { FatalError, GENERIC_ERROR } from './exit.ts';

/** JSON text whose order of fields is final. */
export interface JsonText {
  readonly json: string;
}

/** The JSON of an API type such as `v1alpha1.Application`: fields in the order of the Go struct. */
export const typedJson = (type: string, value: object): JsonText => ({
  json: toJson(messageType(type), value),
});

/** An object whose fields keep the order in which they are written here. */
export const orderedJson = (fields: Readonly<Record<string, unknown>>): JsonText => ({
  json: `{${Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${JSON.stringify(name)}:${jsonOf(value)}`)
    .join(',')}}`,
});

/** A list of texts from the functions above. */
export const jsonList = (items: readonly JsonText[]): JsonText => ({
  json: `[${items.map(({ json }) => json).join(',')}]`,
});

const isJsonText = (value: unknown): value is JsonText =>
  typeof value === 'object' && value !== null && 'json' in value && typeof value.json === 'string';

/** The compact JSON of a value; objects have sorted keys, like maps in Go. */
export const jsonOf = (value: unknown): string => (isJsonText(value) ? value.json : stringifyJson(value));

/** Go's `json.Indent` with two spaces: only adds white space. */
export function indentJson(json: string): string {
  let depth = 0;
  const line = (): string => `\n${'  '.repeat(depth)}`;
  return json.replace(/"(?:[^"\\]|\\.)*"|\{\}|\[\]|[{}[\],:]/gs, (token) => {
    if (token === '{' || token === '[') {
      depth++;
      return token + line();
    }
    if (token === '}' || token === ']') {
      depth--;
      return line() + token;
    }
    if (token === ',') return token + line();
    return token === ':' ? ': ' : token;
  });
}

/** The YAML of a value. */
export const yamlOf = (value: unknown): string => stringifyYaml(parseJson(jsonOf(value)));

/** Prints a value in the format `json` or `yaml`. Throws for others. */
export const printResource = (cli: Cli, value: unknown, format: string): void =>
  cli.print(formatted(value, format));

function formatted(value: unknown, format: string): string {
  if (format === 'json') return `${indentJson(jsonOf(value))}\n`;
  if (format === 'yaml') return yamlOf(value);
  throw unknownFormat(format);
}

/** Prints objects of one API type as a list; a single one without the list if `isSingle` is set. */
export function printResources(cli: Cli, items: readonly JsonText[], format: string, isSingle = false): void {
  const [first] = items;
  printResource(cli, isSingle && items.length === 1 ? first : jsonList(items), format);
}

/** An object of Argo CD as a manifest, with its version and kind. */
export const manifestOf = (kind: 'Application' | 'AppProject', value: object): Record<string, unknown> => ({
  ...Object(parseJson(typedJson(`v1alpha1.${kind}`, value).json)),
  apiVersion: 'argoproj.io/v1alpha1',
  kind,
});

/** Manifests for a repository, without status and namespace. A single one is not in a list. */
export function manifestText(manifests: readonly object[], format: string): string {
  const items = manifests.map(withoutState);
  const list = items.length === 0 ? null : items;
  return formatted(items.length === 1 ? items[0] : list, format);
}

/** Prints the {@link manifestText}. */
export const printManifests = (cli: Cli, manifests: readonly object[], format: string): void =>
  cli.print(manifestText(manifests, format));

/** A secret whose values a user can read. */
export function readableSecret(secret: KubernetesObject): KubernetesObject {
  const { data: _data, ...rest } = secret;
  return { ...rest, stringData: Object.fromEntries(secretData(secret)) };
}

function withoutState(manifest: object): object {
  const { status: _status, metadata, ...rest } = Object(manifest);
  const { creationTimestamp: _time, namespace: _namespace, ...kept } = Object(metadata);
  return metadata === undefined ? rest : { ...rest, metadata: kept };
}

/** The error for a format that a command does not know. */
export const unknownFormat = (format: string): FatalError =>
  new FatalError(`unknown output format: ${format}`, GENERIC_ERROR);

/** Lines of names and values below each other, as in `Name:   guestbook`. */
export const field = (name: string, value: string): string => `${name.padEnd(20)}${value}`;
