/** Objects that people edit as YAML or with forms: what they may change, and how the changes are brought together. */
import type { Application, ApplicationSet, AppProject, ObjectMeta } from '../../api/types.ts';
import { ArgoError } from '../../errors.ts';
import { isObject, type JsonObject, own } from '../../json/index.ts';
import { applyMergePatch, createMergePatch } from '../../json/patch.ts';
import { parseYaml, stringifyYaml } from '../../yaml/index.ts';

/** The objects that people write themselves. */
export interface Documents {
  readonly Application: Application;
  readonly ApplicationSet: ApplicationSet;
  readonly AppProject: AppProject;
}
export type DocumentKind = keyof Documents;

type Editable = { readonly metadata: ObjectMeta; readonly spec: unknown };

/** What the API cannot do without. */
const REQUIRED: Readonly<Record<DocumentKind, string | undefined>> = {
  Application: 'destination',
  ApplicationSet: 'template',
  AppProject: undefined,
};
const EDITABLE_METADATA = ['labels', 'annotations', 'finalizers'] as const;

/** Whether a setting is the same as a missing one. */
export const isEmpty = (value: unknown): boolean =>
  value === undefined ||
  value === '' ||
  value === false ||
  (Array.isArray(value) && value.length === 0) ||
  (isObject(value) && Object.keys(value).length === 0);

/** Settings whose content belongs to the author of a chart, so nothing in it is empty by accident. */
const LEFT_ALONE: ReadonlySet<string> = new Set(['valuesObject']);

/** Leaves out the rows of lists that a person has added to a form and not filled in. */
export function withoutEmptyRows<T>(value: T): T {
  const visit = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(visit).filter((row) => !isEmptyRow(row));
    if (!isObject(part)) return part;
    return Object.fromEntries(
      Object.entries(part).map(([key, child]) => [key, LEFT_ALONE.has(key) ? child : visit(child)]),
    );
  };
  return visit(value) as T;
}

const isEmptyRow = (row: unknown): boolean =>
  isEmpty(row) || (isObject(row) && Object.values(row).every(isEmpty));

/** What people may edit of an object: not its status and not what the servers write into its metadata. */
export function editablePart({ metadata, spec }: Editable): { metadata: JsonObject; spec: unknown } {
  const parts = EDITABLE_METADATA.map((key) => [key, metadata[key]] as const);
  return { metadata: Object.fromEntries(parts.filter(([, value]) => !isEmpty(value))), spec };
}

/** An object without what the server has written into its metadata, as requests that create objects want it. */
export function withoutServerFields<T extends Editable>(object: T): T {
  const { name, namespace, labels, annotations, finalizers } = object.metadata;
  const metadata = Object.entries({ name, namespace, labels, annotations, finalizers });
  return { ...object, metadata: Object.fromEntries(metadata.filter(([, value]) => value !== undefined)) };
}

/** The editable part as YAML. */
export const editableText = (object: Editable): string => stringifyYaml(editablePart(object));

/**
 * Brings the changes of a person into the newest version of an object, so that nothing is lost that others have
 * changed in the meantime.
 */
export function withChanges<T extends Editable>(latest: T, before: T, after: T): T {
  const patch = createMergePatch(editablePart(before), editablePart(after));
  return applyMergePatch(latest, patch) as T;
}

/** An object as the YAML that a person would write. */
export function documentText<K extends DocumentKind>(kind: K, object: Documents[K]): string {
  const { metadata, spec } = editablePart(object);
  const { name = '', namespace } = object.metadata;
  return stringifyYaml({
    apiVersion: 'argoproj.io/v1alpha1',
    kind,
    metadata: { name, ...(namespace ? { namespace } : {}), ...metadata },
    spec,
  });
}

/** Reads a whole object from YAML. */
export function readDocument<K extends DocumentKind>(kind: K, text: string): Documents[K] {
  const value = parseYaml(text);
  checkDocument(kind, value);
  return value;
}

/** Puts an edited part back into the object that it came from. What was taken out of the text is taken out here. */
export function readEditablePart<K extends DocumentKind>(
  kind: K,
  object: Documents[K],
  text: string,
): Documents[K] {
  const value = parseYaml(text);
  const metadata = isObject(value) ? own(value, 'metadata') : undefined;
  const edited = {
    ...object,
    metadata: {
      ...object.metadata,
      ...Object.fromEntries(
        EDITABLE_METADATA.map((key) => [key, isObject(metadata) ? own(metadata, key) : undefined]),
      ),
    },
    spec: isObject(value) ? own(value, 'spec') : undefined,
  };
  checkDocument(kind, edited);
  return edited;
}

/** Checks that parsed YAML can be such an object and says what is wrong otherwise. */
export function checkDocument<K extends DocumentKind>(
  kind: K,
  value: unknown,
): asserts value is Documents[K] {
  const problem = documentProblem(kind, value);
  if (problem !== undefined) throw new ArgoError('INVALID_ARGUMENT', problem);
}

function documentProblem(kind: DocumentKind, value: unknown): string | undefined {
  if (!isObject(value)) return 'This is not an object';
  const actual = own(value, 'kind');
  if (actual !== undefined && actual !== kind) return `This is a ${String(actual)}, but ${kind} is needed`;
  if (!isObject(own(value, 'metadata'))) return 'metadata is missing';
  const spec = own(value, 'spec');
  if (!isObject(spec)) return 'spec is missing';
  const required = REQUIRED[kind];
  if (required !== undefined && !isObject(own(spec, required))) return `spec.${required} is missing`;
  return undefined;
}
