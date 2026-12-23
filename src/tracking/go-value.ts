import { isObject, own, sortedKeys } from '../json/index.ts';

/** Describes a decoded JSON value like Go's `%v is of the type %T`, which Kubernetes uses in its accessor errors. */
export const describeGoValue = (value: unknown): string => `${goText(value)} is of the type ${goType(value)}`;

function goText(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (Array.isArray(value)) return `[${value.map(goText).join(' ')}]`;
  if (isObject(value)) {
    const entries = sortedKeys(value).map((key) => `${key}:${goText(own(value, key))}`);
    return `map[${entries.join(' ')}]`;
  }
  return String(value);
}

function goType(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (Array.isArray(value)) return '[]interface {}';
  if (typeof value === 'object') return 'map[string]interface {}';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'bigint' || Number.isInteger(value)) return 'int64';
  return typeof value === 'number' ? 'float64' : 'string';
}
