import { equalJson, type JsonObject, stringifyJson } from '../../src/json/index.ts';

/** Lists the paths at which two JSON values differ. */
export function differences(actual: unknown, expected: unknown, path = ''): string[] {
  if (equalJson(actual, expected)) return [];
  const isBranch = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null;
  if (isBranch(actual) && isBranch(expected) && Array.isArray(actual) === Array.isArray(expected)) {
    return [...new Set([...Object.keys(actual), ...Object.keys(expected)])].flatMap((key) =>
      differences(actual[key], expected[key], `${path}.${key}`),
    );
  }
  const text = (value: unknown): string =>
    value === undefined ? 'nothing' : stringifyJson(value).slice(0, 200);
  return [`${path}: got ${text(actual)}, want ${text(expected)}`];
}
