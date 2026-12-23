/** Reading and changing the data of ConfigMaps and Secrets. */
import { getObject, setOwn } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';

/** Text values by key, such as the data of a ConfigMap or the decoded data of a Secret. */
export type Data = ReadonlyMap<string, string>;

const textEntries = (object: KubernetesObject | undefined): [string, string][] =>
  Object.entries(getObject(object, 'data') ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );

/** `data` of a ConfigMap. */
export const configMapData = (configMap: KubernetesObject | undefined): Data =>
  new Map(textEntries(configMap));

/** `data` of a Secret, decoded as UTF-8. */
export const secretData = (secret: KubernetesObject | undefined): Data =>
  new Map(textEntries(secret).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')]));

/** One value of a Secret as bytes, `undefined` when it has none. */
export function secretBytes(secret: KubernetesObject, key: string): Buffer | undefined {
  const value = getObject(secret, 'data')?.[key];
  return typeof value === 'string' ? Buffer.from(value, 'base64') : undefined;
}

/** A copy of a ConfigMap with other data. */
const withConfigMapData = (configMap: KubernetesObject, data: Data): KubernetesObject => ({
  ...configMap,
  data: Object.fromEntries(data),
});

/** A copy of a ConfigMap with changed data; `undefined` removes a value. */
export function withConfigMapChanges(
  configMap: KubernetesObject,
  changes: ReadonlyMap<string, string | undefined>,
): KubernetesObject {
  const data = new Map<string, string | undefined>([...configMapData(configMap), ...changes]);
  const kept = [...data].filter((entry): entry is [string, string] => entry[1] !== undefined);
  return withConfigMapData(configMap, new Map(kept));
}

/** Values to set in a Secret; `undefined` removes one. */
export type SecretChanges = ReadonlyMap<string, string | Buffer | undefined>;

/** A copy of a Secret with changed data. What does not change keeps its bytes, even when they are not UTF-8. */
export function withSecretData(secret: KubernetesObject, changes: SecretChanges): KubernetesObject {
  const data = { ...getObject(secret, 'data') };
  for (const [key, value] of changes) {
    if (value === undefined) delete data[key];
    else setOwn(data, key, Buffer.from(value).toString('base64'));
  }
  return { ...secret, data };
}
