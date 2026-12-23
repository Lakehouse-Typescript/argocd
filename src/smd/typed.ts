/** Values that know their type: the operations of structured-merge-diff on them. */
import { ArgoError } from '../errors.ts';
import { type Comparison, compare } from './compare.ts';
import type { FieldSet } from './field-set.ts';
import { merge } from './merge.ts';
import { removeItems } from './remove.ts';
import { COMMON_TYPES, DEDUCED, Schema, type TypeRef } from './schema.ts';
import { toFieldSet } from './to-field-set.ts';
import { validate } from './validate.ts';
import { type Problem, throwProblems } from './walk.ts';

/** Options of {@link ParseableType.parse}. */
export interface ParseOptions {
  /** Accept lists that have several items with the same key. */
  allowDuplicates?: boolean;
}

/** A type of a schema. */
export class ParseableType {
  readonly schema: Schema;
  readonly ref: TypeRef;

  constructor(schema: Schema, ref: TypeRef) {
    this.schema = schema;
    this.ref = ref;
  }

  /** True when the schema has this type. */
  get isValid(): boolean {
    return this.schema.resolve(this.ref) !== undefined;
  }

  /** Checks a JSON value and returns it as a value of this type. Throws an error that lists all problems. */
  parse(value: unknown, options: ParseOptions = {}): TypedValue {
    throwProblems(validate(this.schema, this.ref, value, options.allowDuplicates ?? false));
    return new TypedValue(this, value);
  }
}

/** The type for objects without a schema: maps are compared entry by entry, lists as a whole. */
export const deducedType = new ParseableType(new Schema(new Map(COMMON_TYPES)), DEDUCED);

/** A JSON value with its type. The operations never change it. Results share parts with their operands. */
export class TypedValue {
  readonly type: ParseableType;
  readonly value: unknown;

  /** Use {@link ParseableType.parse}, which checks the value. */
  constructor(type: ParseableType, value: unknown) {
    this.type = type;
    this.value = value;
  }

  /** The set of all leaf fields and list items. */
  toFieldSet(): FieldSet {
    return this.#checked((problems) => toFieldSet(this.type.schema, this.type.ref, this.value, problems));
  }

  /** Lists the fields that `other`, a later version of this value, has added, modified and removed. */
  compare(other: TypedValue): Comparison {
    this.#requireSameType(other);
    return this.#checked((problems) =>
      compare(this.type.schema, this.type.ref, this.value, other.value, problems),
    );
  }

  /** Returns this value with all fields that `changes` has. Nothing is removed. */
  merge(changes: TypedValue): TypedValue {
    this.#requireSameType(changes);
    const merged = this.#checked((problems) =>
      merge(this.type.schema, this.type.ref, this.value, changes.value, problems),
    );
    return new TypedValue(this.type, merged ?? null);
  }

  /** Returns this value without the given fields. A list or map that loses its last item becomes null. */
  removeItems(fields: FieldSet): TypedValue {
    return new TypedValue(this.type, removeItems(this.type.schema, this.type.ref, this.value, fields));
  }

  #checked<T>(work: (problems: Problem[]) => T): T {
    const problems: Problem[] = [];
    const result = work(problems);
    throwProblems(problems);
    return result;
  }

  #requireSameType({ type }: TypedValue): void {
    if (type.schema !== this.type.schema) {
      throw new ArgoError('INVALID_ARGUMENT', 'expected objects with types from the same schema');
    }
    if (type.ref.namedType !== this.type.ref.namedType) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `expected objects of the same type, but got ${this.type.ref.namedType} and ${type.ref.namedType}`,
      );
    }
  }
}
