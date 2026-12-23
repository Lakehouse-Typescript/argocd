/**
 * Structured merge and diff: the algorithms behind server-side apply.
 *
 * A {@link TypeParser} knows the types of a cluster. A {@link ParseableType} turns an object into a
 * {@link TypedValue}, which can be compared, merged and reduced field by field. A {@link FieldSet} is a set of fields
 * as `metadata.managedFields` stores it. Port of sigs.k8s.io/structured-merge-diff.
 */
export type { Comparison } from './compare.ts';
export { FieldSet } from './field-set.ts';
export { TypeParser } from './openapi.ts';
export {
  elementText,
  type KeyElement,
  type KeyField,
  keyElement,
  type Path,
  type PathElement,
  pathText,
  type ValueElement,
} from './path.ts';
export { readSchema, type Schema, type TypeRef } from './schema.ts';
export { deducedType, ParseableType, type ParseOptions, TypedValue } from './typed.ts';
