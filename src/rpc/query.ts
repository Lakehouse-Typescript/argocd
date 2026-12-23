/** Sets the fields of a request from the path and the query of a URL, as grpc-gateway does. */
import { ArgoError } from '../errors.ts';
import { numberError, parseInt64 } from '../gotemplate/strconv.ts';
import { isObject, type JsonObject, toExactNumber } from '../json/index.ts';
import type { FieldType, MessageType, TypeRef } from './schema.ts';

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/**
 * Sets a field. The path has the names of the .proto file, such as `id.value`. Lists take all values, other fields the
 * first one. Unknown fields are ignored. Throws INVALID_ARGUMENT with the message of the original.
 */
export function setField(
  type: MessageType,
  message: JsonObject,
  path: string,
  values: readonly string[],
): void {
  const names = path.split('.');
  let target = message;
  let owner = type;
  for (const [i, name] of names.entries()) {
    const field = owner.fields.find((one) => one.protoName === name && one.number > 0);
    if (field === undefined) return;
    const next = names[i + 1];
    const { message: inner, item, kind } = field.type;
    if (next === undefined) {
      target[field.name] = item === undefined ? scalar(field, values[0] ?? '') : list(item, values);
      return;
    }
    if (item !== undefined) throw invalid(`unexpected repeated field in ${path}`);
    if (kind !== 'message' || inner === undefined)
      throw invalid(`unexpected nested field ${next} in ${names.slice(0, i + 1).join('.')}`);
    const known = target[field.name];
    const nested = isObject(known) ? known : {};
    target[field.name] = nested;
    target = nested;
    owner = inner;
  }
}

function list(item: TypeRef, values: readonly string[]): unknown[] {
  if (item.kind === 'string') return [...values];
  if (item.kind === 'int64') return values.map((value) => integer(value, 64));
  throw invalid(`unsupported field type ${item.isPointer ? '*' : ''}${item.goType}`);
}

/** The value of a field of one of the types that requests have in their URLs. */
function scalar({ type }: FieldType, value: string): unknown {
  switch (type.kind) {
    case 'string':
      return value;
    case 'bool':
      return bool(value);
    case 'int32':
      return integer(value, 32);
    case 'int64':
      return integer(value, 64);
    default:
      throw invalid(`field type *${type.goType} is not supported in query parameters`);
  }
}

function bool(text: string): boolean {
  if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(text)) return true;
  if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(text)) return false;
  throw invalid(numberError('ParseBool', text, 'syntax'));
}

function integer(text: string, bits: number): number | bigint {
  const { value, error } = parseInt64(text, 0);
  const problem = error ?? (BigInt.asIntN(bits, value) === value ? undefined : 'range');
  if (problem !== undefined) throw invalid(numberError('ParseInt', text, problem));
  return toExactNumber(value);
}
