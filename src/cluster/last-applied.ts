/** The `last-applied-configuration` annotation and the patches `kubectl apply` builds with it. */
import { LAST_APPLIED_ANNOTATION } from '../diff/index.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { cloneJson, getObject, isObject, type JsonObject, parseJson, stringifyJson } from '../json/index.ts';
import { createThreeWayMergePatch } from '../json/patch.ts';
import { createThreeWayStrategicPatch } from '../kube/strategic-merge.ts';
import type { StructSchema } from '../kube/typed.ts';
import { annotationOf, type KubernetesObject } from '../kube/types.ts';
import type { PatchType } from './client.ts';

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/**
 * The patch that brings `current` to `modified` and removes what only the last applied configuration has. Without a
 * struct it is a JSON merge patch.
 */
export function threeWayPatch(
  modified: KubernetesObject,
  current: KubernetesObject,
  struct: StructSchema | undefined,
): { type: PatchType; patch: JsonObject } {
  const text = annotationOf(current, LAST_APPLIED_ANNOTATION) ?? '';
  try {
    const original = parseLastApplied(text);
    if (struct)
      return {
        type: 'strategic',
        patch: createThreeWayStrategicPatch(original, modified, current, { struct, strict: true }),
      };
    const patch = createThreeWayMergePatch(original, modified, current);
    if ('apiVersion' in patch || 'kind' in patch || getObject(patch, 'metadata')?.name !== undefined)
      throw invalid('At least one of apiVersion, kind and name was changed');
    return { type: 'merge', patch };
  } catch (error) {
    // Unlike kubectl this does not print the contents of secrets.
    const print = (value: string): string => (modified.kind === 'Secret' ? '(hidden)' : value);
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `creating patch with:\noriginal:\n${print(text)}\nmodified:\n${print(encode(modified))}\ncurrent:\n${print(encode(current))}\nfor: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function parseLastApplied(text: string): JsonObject {
  if (text === '') return {};
  try {
    const value = parseJson(text);
    if (isObject(value)) return value;
  } catch {
    // Reported below.
  }
  throw invalid('invalid JSON document');
}

const encode = (object: JsonObject): string => `${stringifyJson(object)}\n`;

/** A copy with the object itself, without the annotation, as last applied configuration. */
export function withLastApplied(object: KubernetesObject): KubernetesObject {
  const { [LAST_APPLIED_ANNOTATION]: _previous, ...annotations } =
    getObject(object, 'metadata', 'annotations') ?? {};
  const place = (values: JsonObject): KubernetesObject => ({
    ...cloneJson(object),
    metadata: { ...cloneJson(object.metadata), annotations: values as Record<string, string> },
  });
  return place({ ...annotations, [LAST_APPLIED_ANNOTATION]: encode(place(annotations)) });
}

/** Refreshes the last applied configuration of an object that has one. */
export const withUpdatedAnnotation = (object: KubernetesObject): KubernetesObject =>
  annotationOf(object, LAST_APPLIED_ANNOTATION) ? withLastApplied(object) : object;

/** A copy without null fields. Null entries of lists stay. */
export function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([key, item]) => [key, withoutNulls(item)]),
  );
}
