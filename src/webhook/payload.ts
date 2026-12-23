/** Reads the fields of a webhook payload with the types that the sender should use. */
import { getArray, isObject, own } from '../json/index.ts';
import { parseUserJson } from '../repo/json-text.ts';
import { invalid } from './request.ts';

/** A payload. Fields that are not there are empty as in Go; those with another type are an error. */
export class Payload {
  readonly #value: unknown;
  readonly #type: string;

  private constructor(value: unknown, type: string) {
    this.#value = value;
    this.#type = type;
  }

  /** Reads JSON. `type` is the name that the original has for the payload; its errors contain it. */
  static parse(body: Buffer, type: string): Payload {
    const value = parseUserJson(body.toString('utf8'));
    if (value !== null && !isObject(value))
      throw invalid(`json: cannot unmarshal ${kindOf(value)} into Go value of type ${type}`);
    return new Payload(value, type.replace(/^.*\./, ''));
  }

  text(...path: string[]): string {
    const value = this.#at(path) ?? '';
    if (typeof value !== 'string') throw this.#mismatch(value, path, 'string');
    return value;
  }

  /** A whole number, as text because it may be larger than JavaScript's numbers. */
  id(...path: string[]): string {
    const value = this.#at(path) ?? 0;
    if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) throw this.#mismatch(value, path, 'int64');
    return String(value);
  }

  list(...path: string[]): Payload[] {
    const value = this.#at(path) ?? [];
    if (!Array.isArray(value)) throw this.#mismatch(value, path, '[]object');
    return value.map((item) => new Payload(item, [this.#type, ...path].join('.')));
  }

  texts(...path: string[]): string[] {
    return this.list(...path).map((item) => item.text());
  }

  has(...path: string[]): boolean {
    return (this.#at(path) ?? null) !== null;
  }

  /** The objects in a list whose type is not checked. */
  loose(...path: string[]): unknown[] {
    return getArray(this.#value, ...path);
  }

  #at(path: readonly string[]): unknown {
    let value = this.#value;
    for (const [index, step] of path.entries()) {
      if (value === null || value === undefined) return undefined;
      if (!isObject(value)) throw this.#mismatch(value, path.slice(0, index), 'object');
      value = own(value, step);
    }
    return value;
  }

  #mismatch(value: unknown, path: readonly string[], type: string): Error {
    const field = [this.#type, ...path].join('.');
    return invalid(`json: cannot unmarshal ${kindOf(value)} into Go struct field ${field} of type ${type}`);
  }
}

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number' && !Number.isInteger(value)) return `number ${value}`;
  return typeof value === 'bigint' ? 'number' : typeof value;
}
