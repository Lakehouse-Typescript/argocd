/** The functions of the standard library that render values as JSON, YAML and TOML text. */
import { general } from './define.ts';
import type { Machine } from './machine.ts';
import { formatNumber, formatShortest } from './numbers.ts';
import { quoteGoJson, quoteJson } from './text.ts';
import {
  type Builtin,
  type Cell,
  JArray,
  type JFunction,
  JObject,
  type Primitive,
  ready,
  typeOf,
  type Value,
} from './values.ts';

/** A step of rendering. The nesting is bounded by the stack limit of the machine. */
type Rendering = Generator<Value | undefined, string, Value>;

function checkDepth(machine: Machine, depth: number): void {
  if (depth <= 0) machine.fail('max manifest depth exceeded, possible infinite recursion');
}

function isEmpty(value: Value): boolean {
  if (value instanceof JArray) return value.cells.length === 0;
  return value instanceof JObject && value.names(false).length === 0;
}

function isFunction(
  value: Exclude<Value, Primitive | JArray | JObject> | JArray | JObject,
): value is JFunction {
  return !(value instanceof JArray || value instanceof JObject);
}

function describePath(path: readonly string[]): string {
  return `[${path.join(' ')}]`;
}

/** Puts the parts of a document together and keeps an eye on its size. */
function assemble(machine: Machine, open: string, parts: string[], separator: string, close: string): string {
  const text = open + parts.join(separator) + close;
  machine.chargeText(text.length);
  machine.chargeReading(text);
  return text;
}

// JSON

interface JsonStyle {
  readonly indent: string;
  readonly newline: string;
  readonly separator: string;
}

function* renderJson(
  machine: Machine,
  value: Value,
  style: JsonStyle,
  path: string[],
  indent: string,
  depth: number,
): Rendering {
  checkDepth(machine, depth);
  if (typeof value === 'string') return quoteGoJson(value);
  if (typeof value === 'number') return formatShortest(value);
  if (value === null || typeof value === 'boolean') return String(value);
  if (isFunction(value)) machine.fail(`tried to manifest function at ${describePath(path)}`);
  const inner = indent + style.indent;
  const parts: string[] = [];
  if (value instanceof JArray) {
    for (const [i, cell] of value.cells.entries()) {
      const element = ready(cell) ?? (yield machine.force(cell));
      path.push(String(i));
      parts.push(inner + (yield* renderJson(machine, element, style, path, inner, depth - 1)));
      path.pop();
    }
  } else {
    for (const name of value.names(false)) {
      const member = value.peek(name) ?? (yield machine.field(value, 0, name));
      path.push(name);
      const text = yield* renderJson(machine, member, style, path, inner, depth - 1);
      path.pop();
      parts.push(inner + quoteGoJson(name) + style.separator + text);
    }
  }
  const [open, close] = value instanceof JArray ? '[]' : '{}';
  return assemble(
    machine,
    open + style.newline,
    parts,
    `,${style.newline}`,
    `${style.newline}${indent}${close}`,
  );
}

const manifestJsonEx = general(
  ['value', 'indent'],
  [
    { name: 'newline', value: '\n' },
    { name: 'key_val_sep', value: ': ' },
  ],
  (machine, [value, indent, newline, separator]) => {
    const style = {
      indent: machine.expectString(indent!),
      newline: machine.expectString(newline!),
      separator: machine.expectString(separator!),
    };
    return machine.start(renderJson(machine, value!, style, [], '', machine.maxStack));
  },
);

// YAML

const YAML_INDENT = '  ';
const YAML_UNSAFE = /[^A-Za-z0-9_\-/.]/;
const YAML_RESERVED = /^(?:true|false|yes|no|on|off|y|n|\.nan|[-+]?\.inf|null|-|---)$/i;
const YAML_DATE = /^[0-9]*-[0-9]*-[0-9]*$/;
const YAML_BINARY = /^[-+]?0b[01_]+$/;
/** Not anchored, so it also matches in the middle of a key. */
const YAML_HEXADECIMAL = /0x[0-9a-fA-F_]/;
const YAML_NAMED_NUMBER = /^(?:[-+]?inf(?:inity)?|nan)$/i;
/** Floating point literals of Go. */
const DECIMAL_NUMBER =
  /^[-+]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:e[-+]?\d+(?:_\d+)*)?$/i;
const HEXADECIMAL_NUMBER =
  /^[-+]?0x(?:_?([\da-f]+(?:_[\da-f]+)*)(?:\.(?:[\da-f]+(?:_[\da-f]+)*)?)?|\.[\da-f]+(?:_[\da-f]+)*)p([-+]?\d+(?:_\d+)*)$/i;

/** Whether Go's `strconv.ParseFloat` accepts a text. It refuses numbers that are too large. */
function isGoNumber(text: string): boolean {
  if (YAML_NAMED_NUMBER.test(text)) return true;
  if (DECIMAL_NUMBER.test(text)) return Number.isFinite(Number(text.replaceAll('_', '')));
  const match = HEXADECIMAL_NUMBER.exec(text);
  if (match === null) return false;
  const [, digits = '0', exponent = '0'] = match.map((part) => part?.replaceAll('_', ''));
  const mantissa = Number.parseInt(digits, 16);
  return mantissa === 0 || Number.isFinite(mantissa * 2 ** Number(exponent));
}

/** Whether a key can be written without quotes. */
function isBareKey(key: string): boolean {
  if (key === '' || YAML_UNSAFE.test(key) || YAML_RESERVED.test(key)) return false;
  return !(YAML_DATE.test(key) || YAML_BINARY.test(key) || YAML_HEXADECIMAL.test(key) || isGoNumber(key));
}

interface YamlStyle {
  readonly indentArrays: boolean;
  readonly quoteKeys: boolean;
}

function yamlString(text: string, indent: string): string {
  if (!text.endsWith('\n')) return quoteJson(text);
  const lines = text.slice(0, -1).split('\n');
  return `|${lines.map((line) => `\n${indent}${YAML_INDENT}${line}`).join('')}`;
}

function* renderYaml(
  machine: Machine,
  value: Value,
  style: YamlStyle,
  indent: string,
  depth: number,
): Rendering {
  checkDepth(machine, depth);
  if (typeof value === 'string') return yamlString(value, indent);
  if (typeof value === 'number') return formatShortest(value);
  if (value === null || typeof value === 'boolean') return String(value);
  if (isFunction(value)) return '';
  const deeper = indent + YAML_INDENT;
  const parts: string[] = [];
  if (value instanceof JArray) {
    if (isEmpty(value)) return '[]';
    for (const cell of value.cells) {
      const element = ready(cell) ?? (yield machine.force(cell));
      const isContainer = element instanceof JArray || element instanceof JObject;
      const prefix = element instanceof JArray && !isEmpty(element) ? `-\n${deeper}` : '- ';
      parts.push(
        prefix + (yield* renderYaml(machine, element, style, isContainer ? deeper : indent, depth - 1)),
      );
    }
  } else {
    if (isEmpty(value)) return '{}';
    for (const name of value.names(false)) {
      const member = value.peek(name) ?? (yield machine.field(value, 0, name));
      const key = style.quoteKeys || !isBareKey(name) ? quoteJson(name) : name;
      let inner = indent;
      let separator = ' ';
      if ((member instanceof JArray || member instanceof JObject) && !isEmpty(member)) {
        if (member instanceof JObject || style.indentArrays) inner = deeper;
        separator = `\n${inner}`;
      }
      parts.push(`${key}:${separator}${yield* renderYaml(machine, member, style, inner, depth - 1)}`);
    }
  }
  return assemble(machine, '', parts, `\n${indent}`, '');
}

const manifestYamlDoc = general(
  ['value'],
  [
    { name: 'indent_array_in_object', value: false },
    { name: 'quote_keys', value: true },
  ],
  (machine, [value, indentArrays, quoteKeys]) => {
    const style = {
      indentArrays: machine.expectBoolean(indentArrays!),
      quoteKeys: machine.expectBoolean(quoteKeys!),
    };
    return machine.start(renderYaml(machine, value!, style, '', machine.maxStack));
  },
);

// TOML

function tomlKey(key: string): string {
  if (key === '') return "''";
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quoteJson(key);
}

/** Renders one document with a fixed indentation. */
class TomlRenderer {
  private readonly machine: Machine;
  private readonly indent: string;

  constructor(machine: Machine, indent: string) {
    this.machine = machine;
    this.indent = indent;
  }

  /** The fields of a table, first the plain ones, then the ones that become sections of their own. */
  *table(
    object: JObject,
    path: readonly string[],
    indexedPath: readonly string[],
    indent: string,
    depth: number,
  ): Rendering {
    const { machine } = this;
    checkDepth(machine, depth);
    const lines: string[] = [];
    const sections: string[] = [''];
    for (const name of object.names(false)) {
      const value = object.peek(name) ?? (yield machine.field(object, 0, name));
      const childPath = [...path, name];
      const childIndexedPath = [...indexedPath, name];
      if (value instanceof JObject) {
        sections.push(yield* this.section(value, childPath, childIndexedPath, indent, depth - 1));
      } else if (value instanceof JArray && (yield* this.isTableArray(value.cells))) {
        sections.push(yield* this.tableArray(value, childPath, childIndexedPath, indent, depth - 1));
      } else {
        const text = yield* this.value(value, childIndexedPath, false, depth - 1);
        lines.push(...`${tomlKey(name)} = ${text}`.split('\n'));
      }
    }
    const fields = lines.length === 0 ? '' : indent + lines.join(`\n${indent}`);
    return assemble(machine, fields, sections, '\n\n', '');
  }

  private *isTableArray(cells: readonly Cell[]): Generator<Value | undefined, boolean, Value> {
    for (const cell of cells) {
      const element = ready(cell) ?? (yield this.machine.force(cell));
      if (!(element instanceof JObject)) return false;
    }
    return cells.length > 0;
  }

  private *section(
    object: JObject,
    path: readonly string[],
    indexedPath: readonly string[],
    indent: string,
    depth: number,
  ): Rendering {
    checkDepth(this.machine, depth);
    const header = `${indent}[${path.map(tomlKey).join('.')}]${isEmpty(object) ? '' : '\n'}`;
    return header + (yield* this.table(object, path, indexedPath, indent + this.indent, depth - 1));
  }

  private *tableArray(
    array: JArray,
    path: readonly string[],
    indexedPath: readonly string[],
    indent: string,
    depth: number,
  ): Rendering {
    checkDepth(this.machine, depth);
    const parts: string[] = [];
    for (const [i, cell] of array.cells.entries()) {
      // All elements are known to be objects.
      const object = ready(cell) as JObject;
      const header = `${indent}[[${path.map(tomlKey).join('.')}]]${isEmpty(object) ? '' : '\n'}`;
      const childPath = [...indexedPath, String(i)];
      parts.push(header + (yield* this.table(object, path, childPath, indent + this.indent, depth - 1)));
    }
    return assemble(this.machine, '', parts, '\n\n', '');
  }

  private *value(value: Value, path: readonly string[], inline: boolean, depth: number): Rendering {
    const machine: Machine = this.machine;
    checkDepth(machine, depth);
    if (value === null) machine.fail(`Tried to manifest "null" at ${describePath(path)}`);
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'number') return formatNumber(value);
    if (typeof value === 'string') return quoteJson(value);
    if (isFunction(value)) machine.fail(`Tried to manifest function at ${describePath(path)}`);
    const parts: string[] = [];
    if (value instanceof JArray) {
      if (isEmpty(value)) return '[]';
      for (const [i, cell] of value.cells.entries()) {
        const element = ready(cell) ?? (yield machine.force(cell));
        parts.push(yield* this.value(element, [...path, String(i)], true, depth - 1));
      }
      if (inline) return assemble(machine, '[ ', parts, ', ', ' ]');
      return assemble(machine, `[\n${this.indent}`, parts, `,\n${this.indent}`, '\n]');
    }
    for (const name of value.names(false)) {
      const member = value.peek(name) ?? (yield machine.field(value, 0, name));
      parts.push(`${tomlKey(name)} = ${yield* this.value(member, [...path, name], true, depth - 1)}`);
    }
    return assemble(machine, '{ ', parts, ', ', ' }');
  }
}

const manifestTomlEx = general(['value', 'indent'], [], (machine: Machine, [value, indent]) => {
  const renderer = new TomlRenderer(machine, machine.expectString(indent!));
  if (!(value instanceof JObject)) machine.fail(`TOML body must be an object. Got ${typeOf(value!)}`);
  return machine.start(renderer.table(value, [], [], '', machine.maxStack));
});

export const MANIFEST_BUILTINS: ReadonlyMap<string, Builtin> = new Map([
  ['manifestJsonEx', manifestJsonEx],
  ['manifestYamlDoc', manifestYamlDoc],
  ['manifestTomlEx', manifestTomlEx],
]);
