/** Names and values that travel with a call beside its messages. */

/** What a {@link Metadata} can be made from. */
export type MetadataInit = Metadata | Readonly<Record<string, string | readonly string[]>>;

/**
 * Metadata of a call: names in lower case, each with one or more values.
 *
 * Values of names that end in `-bin` are bytes on the wire; here they are base64 texts.
 */
export class Metadata {
  readonly #values = new Map<string, string[]>();

  constructor(init: MetadataInit = {}) {
    const entries = init instanceof Metadata ? init.#values : Object.entries(init);
    for (const [name, values] of entries)
      this.append(name, ...(typeof values === 'string' ? [values] : values));
  }

  /** The first value, or `undefined`. */
  get(name: string): string | undefined {
    return this.#values.get(name.toLowerCase())?.[0];
  }

  /** All values. */
  getAll(name: string): readonly string[] {
    return this.#values.get(name.toLowerCase()) ?? [];
  }

  has(name: string): boolean {
    return this.#values.has(name.toLowerCase());
  }

  /** Replaces all values of a name. */
  set(name: string, ...values: string[]): void {
    this.#values.set(name.toLowerCase(), values);
  }

  /** Adds values to those that are there. */
  append(name: string, ...values: string[]): void {
    const key = name.toLowerCase();
    const known = this.#values.get(key);
    if (known === undefined) this.#values.set(key, values);
    else known.push(...values);
  }

  delete(name: string): void {
    this.#values.delete(name.toLowerCase());
  }

  get isEmpty(): boolean {
    return this.#values.size === 0;
  }

  /** Names with their values. */
  entries(): IterableIterator<[string, readonly string[]]> {
    return this.#values.entries();
  }

  [Symbol.iterator](): IterableIterator<[string, readonly string[]]> {
    return this.entries();
  }
}

/** Characters that gRPC allows in values: visible ones and spaces. Others would break the header. */
const VALID_VALUE = /^[\x20-\x7e]*$/;
const VALID_NAME = /^[0-9a-z_.-]+$/;

/** True for metadata that can be sent; Go drops what cannot. */
export const isSendable = (name: string, value: string): boolean =>
  VALID_NAME.test(name) && !isReserved(name) && VALID_VALUE.test(value);

const RESERVED = new Set([
  'content-type',
  'user-agent',
  'grpc-message-type',
  'grpc-encoding',
  'grpc-message',
  'grpc-status',
  'grpc-timeout',
  'te',
]);

/** True for headers that belong to gRPC itself. */
export const isReserved = (name: string): boolean => name.startsWith(':') || RESERVED.has(name);
