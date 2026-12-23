/** Files with the outcome of comparing applications, to find out what another version of Argo CD does differently. */
import { ArgoError } from '../../../errors.ts';
import {
  getArray,
  getString,
  isObject,
  type JsonObject,
  parseJson,
  stringifyJson,
} from '../../../json/index.ts';
import { fromJson, messageType } from '../../../rpc/index.ts';
import { parseYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import { type JsonText, jsonList, orderedJson, typedJson, yamlOf } from '../../output.ts';

/** What came out for one application. */
export interface AppResult {
  readonly name: string;
  readonly health: string;
  /** A `SyncStatus`. */
  readonly sync: object | undefined;
  /** Each an `ApplicationCondition`. */
  readonly conditions: readonly object[] | undefined;
}

const resultJson = ({ name, health, sync, conditions }: AppResult): JsonText =>
  orderedJson({
    name,
    health,
    sync: sync === undefined ? null : typedJson('v1alpha1.SyncStatus', sync),
    conditions:
      conditions === undefined
        ? null
        : jsonList(conditions.map((condition) => typedJson('v1alpha1.ApplicationCondition', condition))),
  });

/** A result as an object, for a comparison with another one. */
export const resultObject = (result: AppResult): object => Object(parseJson(resultJson(result).json));

/** The text of a file in the format `yaml` or `json`. */
export function resultsText(results: readonly AppResult[], format: string): string {
  const applications = results.length === 0 ? null : jsonList(results.map(resultJson));
  const content = orderedJson({ applications });
  if (format === 'json') return content.json;
  if (format === 'yaml') return yamlOf(content);
  throw new ArgoError('INVALID_ARGUMENT', `format ${format} is not supported`);
}

/** Reads a file with results. The last result counts when a name occurs twice. */
export async function readResults(cli: Cli, path: string): Promise<Map<string, AppResult>> {
  const content = parseYaml(await cli.readFile(path));
  const results = getArray(content, 'applications').filter(isObject).map(readResult);
  return new Map(results.map((result) => [result.name, result]));
}

function readResult(item: JsonObject): AppResult {
  const read = (type: string, value: unknown): object => fromJson(messageType(type), stringifyJson(value));
  const { sync, conditions } = item;
  return {
    name: getString(item, 'name'),
    health: getString(item, 'health'),
    sync: isObject(sync) ? read('v1alpha1.SyncStatus', sync) : undefined,
    conditions: Array.isArray(conditions)
      ? conditions.map((condition) => read('v1alpha1.ApplicationCondition', condition))
      : undefined,
  };
}
