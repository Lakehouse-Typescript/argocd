/** Conversion of JSON text and plain JavaScript data to Jsonnet values. */
import type { Machine } from './machine.ts';
import { goQuote, goQuoteRune, wellFormed } from './text.ts';
import { JArray, makeObject, type Value } from './values.ts';

/** The nesting depth at which Go's `encoding/json` gives up. */
const MAX_DEPTH = 10_000;

const SPACE = /[ \t\r\n]*/y;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/y;
const PLAIN_STRING = /"[^"\\\u0000-\u001f]*"/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const LITERALS: ReadonlyMap<string, readonly [string, Value]> = new Map([
  ['t', ['true', true]],
  ['f', ['false', false]],
  ['n', ['null', null]],
]);

const UNEXPECTED_END = 'unexpected end of JSON input';

class JsonSyntaxError extends Error {}

interface Container {
  /** The elements of an array, or undefined for an object. */
  readonly cells: Value[] | undefined;
  readonly fields: Map<string, Value> | undefined;
  /** The name of the current member. */
  name: string;
}

/** Parses JSON text. The error messages are those of Go's `encoding/json`. */
export function parseJsonText(machine: Machine, text: string): Value {
  machine.charge(text.length);
  try {
    return new JsonParser(machine, text).parse();
  } catch (error) {
    if (error instanceof JsonSyntaxError) machine.fail(`failed to parse JSON: ${error.message}`);
    throw error;
  }
}

class JsonParser {
  private readonly machine: Machine;
  private readonly text: string;
  private at = 0;
  private readonly containers: Container[] = [];
  /** The first number that is too large. Only reported if the syntax is fine. */
  private overflow: string | undefined;

  constructor(machine: Machine, text: string) {
    this.machine = machine;
    this.text = text;
  }

  parse(): Value {
    for (;;) {
      this.machine.charge(4);
      let value = this.valueOrOpen();
      // Without a value, an array or object has been opened, and its first element comes next.
      while (value !== undefined) {
        const container = this.containers.at(-1);
        if (container === undefined) {
          this.skipSpace();
          if (this.at < this.text.length) this.unexpected('after top-level value');
          if (this.overflow !== undefined) throw new JsonSyntaxError(this.overflow);
          return value;
        }
        if (container.cells !== undefined) container.cells.push(value);
        else container.fields!.set(container.name, value);
        value = this.continueContainer(container);
      }
    }
  }

  private skipSpace(): void {
    SPACE.lastIndex = this.at;
    SPACE.test(this.text);
    this.at = SPACE.lastIndex;
  }

  private unexpected(where: string, at = this.at): never {
    const code = this.text.codePointAt(at);
    if (code === undefined) throw new JsonSyntaxError(UNEXPECTED_END);
    throw new JsonSyntaxError(`invalid character ${goQuoteRune(String.fromCodePoint(code))} ${where}`);
  }

  private match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.at;
    if (!pattern.test(this.text)) return undefined;
    const token = this.text.slice(this.at, pattern.lastIndex);
    this.at = pattern.lastIndex;
    return token;
  }

  /** Parses a value, but of an array or object only the beginning unless it is empty. */
  private valueOrOpen(): Value | undefined {
    this.skipSpace();
    const character = this.text[this.at] ?? '';
    if (character === '"') return this.string();
    if (character === '{' || character === '[') return this.open(character === '[');
    if (character === '-' || (character >= '0' && character <= '9')) return this.number();
    const literal = LITERALS.get(character);
    if (literal === undefined) this.unexpected('looking for beginning of value');
    const [word, value] = literal;
    for (let i = 1; i < word.length; i++) {
      if (this.text[this.at + i] === word[i]) continue;
      this.unexpected(`in literal ${word} (expecting '${word[i]}')`, this.at + i);
    }
    this.at += word.length;
    return value;
  }

  private open(isArray: boolean): Value | undefined {
    if (this.containers.length >= MAX_DEPTH) throw new JsonSyntaxError('exceeded max depth');
    this.at++;
    this.skipSpace();
    if (isArray) {
      if (this.text[this.at] === ']') {
        this.at++;
        return new JArray([]);
      }
      this.containers.push({ cells: [], fields: undefined, name: '' });
      return undefined;
    }
    if (this.text[this.at] === '}') {
      this.at++;
      return makeObject([]);
    }
    const container: Container = { cells: undefined, fields: new Map(), name: '' };
    this.containers.push(container);
    this.memberName(container);
    return undefined;
  }

  /** Goes to the next element, or returns the finished container. */
  private continueContainer(container: Container): Value | undefined {
    this.skipSpace();
    const character = this.text[this.at];
    const { cells, fields } = container;
    if (character === ',') {
      this.at++;
      if (cells === undefined) this.memberName(container);
      return undefined;
    }
    if (character !== (cells === undefined ? '}' : ']')) {
      this.unexpected(cells === undefined ? 'after object key:value pair' : 'after array element');
    }
    this.at++;
    this.containers.pop();
    return cells === undefined ? makeObject(fields!) : new JArray(cells);
  }

  private memberName(container: Container): void {
    this.skipSpace();
    if (this.text[this.at] !== '"') this.unexpected('looking for beginning of object key string');
    container.name = this.string();
    this.skipSpace();
    if (this.text[this.at] !== ':') this.unexpected('after object key');
    this.at++;
  }

  private string(): string {
    const plain = this.match(PLAIN_STRING);
    if (plain !== undefined) return plain.slice(1, -1);
    const escaped = this.match(STRING);
    if (escaped !== undefined) return wellFormed(JSON.parse(escaped) as string);
    this.stringError();
  }

  /** Finds out what is wrong with the string at the current position. */
  private stringError(): never {
    const { text } = this;
    for (let at = this.at + 1; at < text.length; at++) {
      const character = text[at]!;
      if (character < ' ') this.unexpected('in string', at);
      if (character !== '\\') continue;
      const kind = text[at + 1];
      if (kind === undefined) break;
      if (kind !== 'u') {
        if (!'"\\/bfnrt'.includes(kind)) this.escapeError(text.slice(at, at + 2));
        at++;
        continue;
      }
      const sequence = text.slice(at, at + 6);
      if (!/^\\u[0-9a-fA-F]*$/.test(sequence)) this.escapeError(sequence);
      if (sequence.length < 6) break;
      at += 5;
    }
    throw new JsonSyntaxError(UNEXPECTED_END);
  }

  private escapeError(sequence: string): never {
    const quoted = /^[^`\s\p{C}\p{Z}\ufffd]*$/u.test(sequence) ? `\`${sequence}\`` : goQuote(sequence);
    throw new JsonSyntaxError(`invalid escape sequence ${quoted} in string`);
  }

  private number(): number {
    const start = this.at;
    const token = this.match(NUMBER);
    // The pattern stops in front of an incomplete fraction or exponent.
    const rest = /^(?:-|\.|[eE][-+]?)/.exec(this.text.slice(this.at, this.at + 2));
    if (token === undefined || (rest !== null && rest[0] !== '-')) {
      this.unexpected('in numeric literal', this.at + rest![0].length);
    }
    const value = Number(token);
    if (!Number.isFinite(value)) this.overflow ??= this.overflowMessage(this.text.slice(start, this.at));
    return value;
  }

  private overflowMessage(token: string): string {
    const path = this.containers.map(({ cells, name }) =>
      cells === undefined ? name.replaceAll('~', '~0').replaceAll('/', '~1') : String(cells.length),
    );
    let target = 'Go value';
    if (path.length > 0) {
      target = `${/^[0-9]+$/.test(path.at(-1)!) ? '' : 'Go struct field '}.${path.join('.')}`;
    }
    return `json: cannot unmarshal number ${token} into ${target} of type float64`;
  }
}

function failNumber(machine: Machine, value: number): never {
  machine.fail(Number.isNaN(value) ? 'Not a number' : 'Overflow');
}

/**
 * Converts plain data to a Jsonnet value. Parts that occur several times in the data are converted only once,
 * so data that is small but would be large when written out is no problem. `invalidNumber` reports infinity and
 * NaN.
 */
export function fromPlain(
  machine: Machine,
  data: unknown,
  invalidNumber: (value: number) => never = (value) => failNumber(machine, value),
): Value {
  const known = new Map<object, Value>();
  const convert = (item: unknown): Value => {
    machine.charge(1);
    switch (typeof item) {
      case 'string':
        return wellFormed(item);
      case 'boolean':
        return item;
      case 'number':
        return Number.isFinite(item) ? item : invalidNumber(item);
      case 'bigint':
        return convert(Number(item));
      case 'undefined':
        return null;
      case 'object': {
        if (item === null) return null;
        let value = known.get(item);
        if (value === undefined) {
          if (Array.isArray(item)) {
            value = new JArray(item.map(convert));
          } else {
            const prototype: unknown = Object.getPrototypeOf(item);
            if (prototype !== null && prototype !== Object.prototype) {
              machine.fail(`Not a json type: ${item.constructor.name}`);
            }
            value = makeObject(
              Object.entries(item).map(([name, member]) => [name, convert(member)] as const),
            );
          }
          known.set(item, value);
        }
        return value;
      }
      default:
        return machine.fail(`Not a json type: ${typeof item}`);
    }
  };
  return convert(data);
}
