/** The error for objects that are created a second time with other settings. */
import { quote } from '../gotemplate/strconv.ts';
import { isObject, own } from '../json/index.ts';
import { toJson } from '../rpc/codec.ts';
import { messageType, type TypeRef } from '../rpc/schema.ts';
import { StatusError } from '../settings/status-error.ts';

/**
 * Says which settings are different, as the original does: by the names of the fields in Go, all in one list.
 *
 * @param what What the object is, for the message.
 * @param type The short name of its type in the schema, such as `v1alpha1.Cluster`.
 */
export function specIsDifferent(what: string, type: string, existing: object, wanted: object): StatusError {
  const root: TypeRef = {
    kind: 'message',
    isPointer: false,
    goType: type,
    message: messageType(type),
    item: undefined,
  };
  const keys = differences(root, existing, wanted, []);
  const basic = `existing ${what} spec is different; use upsert flag to force update`;
  const detail = keys.length === 0 ? '' : `; difference in keys ${quote(keys.join(','))}`;
  return new StatusError('InvalidArgument', basic + detail);
}

/** True when two objects are written to the same JSON. */
export const isSameSpec = (type: string, a: object, b: object): boolean =>
  toJson(messageType(type), a) === toJson(messageType(type), b);

/** The path of every value that is different, one after the other. */
function differences(type: TypeRef, a: unknown, b: unknown, path: readonly string[]): readonly string[] {
  if (type.isPointer && (a === undefined || b === undefined)) return a === b ? [] : path;
  switch (type.kind) {
    case 'message':
      return (type.message?.fields ?? []).flatMap((field) => {
        const value = (object: unknown): unknown => own(object, field.name) ?? zeroOf(field.type);
        return differences(field.type, value(a), value(b), [...path, goName(field.name)]);
      });
    case 'list':
    case 'bytes':
      return listDifferences(type, a, b, path);
    case 'map':
      return itemDifferences(type.item, entriesOf(a), entriesOf(b), path);
    case 'time':
      return a === b ? [] : [...path, 'Time'];
    default:
      return a === b ? [] : path;
  }
}

/** Lists with the same items in another order are not different. */
function listDifferences(type: TypeRef, a: unknown, b: unknown, path: readonly string[]): readonly string[] {
  const textOf = (item: unknown): string =>
    type.item?.message && isObject(item) ? toJson(type.item.message, item) : String(item);
  /** The items that the other list does not have, by their position. */
  const missing = (items: readonly unknown[], others: readonly unknown[]): Map<string, unknown> => {
    const counts = new Map<string, number>();
    for (const text of others.map(textOf)) counts.set(text, (counts.get(text) ?? 0) + 1);
    const left = [...items.entries()].filter(([, item]) => {
      const count = counts.get(textOf(item)) ?? 0;
      counts.set(textOf(item), count - 1);
      return count <= 0;
    });
    return new Map(left.map(([index, item]) => [String(index), item]));
  };
  const [listA, listB] = [itemsOf(type, a), itemsOf(type, b)];
  return itemDifferences(type.item, missing(listA, listB), missing(listB, listA), path);
}

function itemDifferences(
  type: TypeRef | undefined,
  a: ReadonlyMap<string, unknown>,
  b: ReadonlyMap<string, unknown>,
  path: readonly string[],
): readonly string[] {
  return [...new Set([...a.keys(), ...b.keys()])].flatMap((key) => {
    const itemPath = [...path, key];
    // Of an object that is only on one side, all values are different that are not empty.
    if (type?.kind === 'message')
      return differences({ ...type, isPointer: false }, a.get(key), b.get(key), itemPath);
    return a.get(key) === b.get(key) ? [] : itemPath;
  });
}

const itemsOf = (type: TypeRef, value: unknown): readonly unknown[] => {
  if (type.kind === 'bytes') return [...Buffer.from(typeof value === 'string' ? value : '', 'base64')];
  return Array.isArray(value) ? value : [];
};

const entriesOf = (value: unknown): Map<string, unknown> =>
  new Map(isObject(value) ? Object.entries(value) : []);

const ZEROS: Partial<Record<TypeRef['kind'], unknown>> = { string: '', bool: false, int32: 0, int64: 0 };

/** What Go has for a value that is missing. */
const zeroOf = ({ isPointer, kind }: TypeRef): unknown => (isPointer ? undefined : ZEROS[kind]);

/** Fields whose names in Go are not those in JSON with a capital letter. */
const GO_NAMES = new Map([
  ['andOperator', 'UseAndOperator'],
  ['apisCount', 'APIsCount'],
  ['apiVersion', 'APIVersion'],
  ['apiVersions', 'APIVersions'],
  ['attemptedAt', 'ModifiedAt'],
  ['awsAuthConfig', 'AWSAuthConfig'],
  ['caData', 'CAData'],
  ['enableLfs', 'EnableLFS'],
  ['exp', 'ExpiresAt'],
  ['gcpServiceAccountKey', 'GCPServiceAccountKey'],
  ['githubAppEnterpriseBaseUrl', 'GitHubAppEnterpriseBaseURL'],
  ['githubAppID', 'GithubAppId'],
  ['githubAppInstallationID', 'GithubAppInstallationId'],
  ['gpg', 'GPG'],
  ['iat', 'IssuedAt'],
  ['id', 'ID'],
  ['jwtTokens', 'JWTTokens'],
  ['sshPrivateKey', 'SSHPrivateKey'],
  ['tlsClientCertData', 'TLSClientCertData'],
  ['tlsClientCertKey', 'TLSClientCertKey'],
  ['tlsClientConfig', 'TLSClientConfig'],
  ['url', 'URL'],
]);

const goName = (name: string): string => GO_NAMES.get(name) ?? name.charAt(0).toUpperCase() + name.slice(1);
