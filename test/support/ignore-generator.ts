/** Random ignore rules. */
import { isObject, type JsonObject } from '../../src/json/index.ts';
import { escapePointerToken } from '../../src/json/patch.ts';
import type { Random } from './conformance.ts';

/** Every place in the object, as reference tokens. */
function places(value: unknown, path: string[] = []): string[][] {
  if (Array.isArray(value)) return value.flatMap((item, i) => places2(item, [...path, String(i)]));
  if (isObject(value)) return Object.keys(value).flatMap((key) => places2(value[key], [...path, key]));
  return [];
}
const places2 = (value: unknown, path: string[]): string[][] => [path, ...places(value, path)];

const jqPath = (random: Random, path: readonly string[]): string =>
  path.map((token) => (/^\d+$/.test(token) ? `[${random.pick([token, ''])}]` : `["${token}"]`)).join('') ||
  '.';

/** A JSON pointer that mostly leads to a field of the object. */
export function randomPointer(random: Random, object: JsonObject): string {
  const path = random.pick(places(object));
  if (random.chance(0.1))
    return random.pick(['', 'spec', 'x/spec', '/', '/spec/none', '/metadata/labels/a~1b', '/kind']);
  return `/${path.map((token) => (random.chance(0.05) ? random.pick(['-1', '+0', '99', 'x']) : escapePointerToken(token))).join('/')}`;
}

/** A jq expression that mostly selects fields of the object. */
export function randomJq(random: Random, object: JsonObject): string {
  const path = `.${jqPath(random, random.pick(places(object)))}`;
  return random.pick([
    path,
    path,
    `${path}?`,
    `.spec.template.spec.containers[] | select(.name == "a")`,
    `${path}, .metadata.labels`,
    '.metadata.annotations | keys[]',
    '.. | select(type == "string")?',
    '.',
    '.metadata.labels["app"], .metadata.labels["b"]',
  ]);
}
