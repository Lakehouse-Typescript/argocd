/** The query parameter `fields` of REST requests, which selects the parts of the response. */
import type { IncomingMessage } from 'node:http';
import { compareText } from '../gotemplate/text.ts';
import { isObject, type JsonObject, setOwn, stringifyJson } from '../json/index.ts';
import { queryValue } from './url.ts';

/**
 * A selection of fields: `items.metadata.name,items.spec` keeps only these, `-items.spec` keeps everything else. The
 * items of lists have the path of the list.
 */
export class FieldMask {
  readonly #paths: ReadonlySet<string>;
  readonly #sorted: readonly string[];
  /** True when the named fields are left out, false when only they are kept. */
  readonly isExclusion: boolean;

  /** `text` is the value of the parameter. */
  constructor(text: string) {
    this.isExclusion = text.startsWith('-');
    this.#paths = new Set((this.isExclusion ? text.slice(1) : text).split(','));
    this.#sorted = [...this.#paths].sort(compareText);
  }

  /** The selection of a request, or `undefined` when it has none. */
  static of(request: IncomingMessage): FieldMask | undefined {
    const text = queryValue(request, 'fields');
    return text === '' ? undefined : new FieldMask(text);
  }

  /** True when the parameter names this path. */
  has(path: string): boolean {
    return this.#paths.has(path);
  }

  /** True when a path of the parameter starts with this text. */
  #isStart(path: string): boolean {
    let low = 0;
    let high = this.#sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareText(this.#sorted[middle] ?? '', path) < 0) low = middle + 1;
      else high = middle;
    }
    return this.#sorted[low]?.startsWith(path) === true;
  }

  /** Selects from a JSON text. Integers lose what a 64-bit float cannot hold, as in Go. */
  apply(json: string): string {
    return stringifyJson(this.#select(JSON.parse(json), ''));
  }

  #select(value: unknown, prefix: string): unknown {
    if (Array.isArray(value)) return value.map((item) => this.#select(item, prefix));
    if (!isObject(value)) return value;
    const kept: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      const isNamed = this.has(path);
      const isKept = this.isExclusion ? !isNamed : isNamed || this.#isStart(path);
      if (isKept) setOwn(kept, key, isNamed ? item : this.#select(item, path));
    }
    return kept;
  }
}
