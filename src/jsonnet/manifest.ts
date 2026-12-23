/** Where the machine sends the parts of a value that it turns into JSON. */
import { formatNumber } from './numbers.ts';
import { compareStrings, quoteJson } from './text.ts';
import type { Primitive, Value } from './values.ts';

/** A JSON value as plain JavaScript data. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [name: string]: JsonValue };

/** Receives a JSON document piece by piece. */
export interface Sink {
  scalar(value: Primitive): void;
  open(isArray: boolean): void;
  /** Announces the next element of the innermost array. */
  element(): void;
  /** Announces the next member of the innermost object. */
  member(name: string): void;
  close(): void;
  /** The Jsonnet value of an expression that asked for the document. */
  result(): Value;
}

interface Container {
  readonly isArray: boolean;
  isEmpty: boolean;
}

/** Writes JSON text the way Jsonnet formats its output, or on a single line. */
export class JsonWriter implements Sink {
  private readonly multiline: boolean;
  private readonly containers: Container[] = [];
  private text = '';
  private indent = '\n';

  constructor(multiline: boolean) {
    this.multiline = multiline;
  }

  scalar(value: Primitive): void {
    this.text += scalarText(value);
  }

  open(isArray: boolean): void {
    this.containers.push({ isArray, isEmpty: true });
    this.text += isArray ? '[' : '{';
    if (this.multiline) this.indent += '   ';
  }

  element(): void {
    const container = this.containers.at(-1)!;
    if (this.multiline) this.text += container.isEmpty ? this.indent : `,${this.indent}`;
    else if (!container.isEmpty) this.text += ', ';
    container.isEmpty = false;
  }

  member(name: string): void {
    this.element();
    this.text += `${quoteJson(name)}: `;
  }

  close(): void {
    const { isArray, isEmpty } = this.containers.pop()!;
    if (this.multiline) this.indent = this.indent.slice(0, -3);
    if (isEmpty) this.text += ' ';
    else if (this.multiline) this.text += this.indent;
    this.text += isArray ? ']' : '}';
  }

  /** Writes plain data. Its nesting is limited by the stack of the program that made it. */
  write(value: JsonValue): void {
    if (value === null || typeof value !== 'object') {
      this.scalar(value);
      return;
    }
    this.open(Array.isArray(value));
    if (Array.isArray(value)) {
      for (const element of value) {
        this.element();
        this.write(element);
      }
    } else {
      for (const name of Object.keys(value).sort(compareStrings)) {
        this.member(name);
        this.write(value[name]!);
      }
    }
    this.close();
  }

  result(): string {
    return this.text;
  }
}

/** A value without parts as JSON text. */
export function scalarText(value: Primitive): string {
  if (typeof value === 'string') return quoteJson(value);
  return typeof value === 'number' ? formatNumber(value) : String(value);
}

/** Builds plain JavaScript data. Objects look like those of `JSON.parse`. */
export class JsonBuilder implements Sink {
  /** The finished document. */
  value: JsonValue = null;
  private readonly containers: (JsonValue[] | { [name: string]: JsonValue })[] = [];
  private readonly names: string[] = [];
  private name = '';

  scalar(value: Primitive): void {
    this.add(value);
  }

  open(isArray: boolean): void {
    this.containers.push(isArray ? [] : {});
    this.names.push(this.name);
  }

  element(): void {}

  member(name: string): void {
    this.name = name;
  }

  close(): void {
    const value = this.containers.pop()!;
    this.name = this.names.pop()!;
    this.add(value);
  }

  result(): null {
    return null;
  }

  private add(value: JsonValue): void {
    const container = this.containers.at(-1);
    if (container === undefined) {
      this.value = value;
    } else if (Array.isArray(container)) {
      container.push(value);
    } else if (this.name === '__proto__') {
      Object.defineProperty(container, this.name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      container[this.name] = value;
    }
  }
}
