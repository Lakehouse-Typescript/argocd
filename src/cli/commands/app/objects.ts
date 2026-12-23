/** Kubernetes objects in the JSON of the API. */
import { ArgoError } from '../../../errors.ts';
import { parseJsonObject } from '../../../json/index.ts';
import type { KubernetesObject } from '../../../kube/types.ts';

/** Reads an object. `undefined` when there is none, which the API also writes as `null`. */
export function objectOf(text: string | undefined): KubernetesObject | undefined {
  if (text === undefined || text === '' || text === 'null') return undefined;
  const object: KubernetesObject = parseJsonObject(text);
  if (!object.kind) throw new ArgoError('INVALID_ARGUMENT', `Object 'Kind' is missing in '${text}'`);
  return object;
}

/** Reads the objects that are there. */
export const objectsOf = (texts: readonly (string | undefined)[]): KubernetesObject[] =>
  texts.map(objectOf).filter((object) => object !== undefined);

/** True for the secrets of Kubernetes itself. */
export const isSecret = ({ group, kind }: { readonly group?: string; readonly kind?: string }): boolean =>
  kind === 'Secret' && !group;
