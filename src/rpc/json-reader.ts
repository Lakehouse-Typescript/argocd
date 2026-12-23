/** Reads messages from JSON as Go's `encoding/json` does: names in any letter case, and its error messages. */
import { ArgoError, errorMessage } from '../errors.ts';
import { type JsonObject, parseJson, setOwn, toExactNumber } from '../json/index.ts';
import { type JsonNode, readJsonText } from './json-text.ts';
import type { FieldType, MessageType, TypeRef } from './schema.ts';
import { parseTimestamp, RFC3339_MICRO } from './time.ts';

/**
 * Reads the first JSON value of a text as a message; an empty text and `null` give an empty message. The result has
 * only the fields of the text. Throws INVALID_ARGUMENT with Go's message.
 */
export function fromJson(type: MessageType, text: string): JsonObject {
  const node = readJsonText(text);
  return node === undefined ? {} : readMessage(type, text, node);
}

/** Reads all JSON values of a text, which follow each other without separators. Throws like {@link fromJson}. */
export function* messagesFromJson(type: MessageType, text: string): Generator<JsonObject> {
  let rest = text;
  for (let node = readJsonText(rest); node !== undefined; node = readJsonText(rest)) {
    yield readMessage(type, rest, node);
    rest = rest.slice(node.end);
  }
}

function readMessage(type: MessageType, text: string, node: JsonNode): JsonObject {
  const reader = new Reader(text, type);
  const message = reader.message(type, node, [], {});
  if (reader.error !== undefined) throw reader.error;
  return message;
}

/** Reads the first JSON value of a text as the value of one field. Throws INVALID_ARGUMENT with Go's message. */
export function fieldFromJson(field: FieldType, owner: MessageType, text: string): unknown {
  const node = readJsonText(text);
  if (node === undefined) return undefined;
  // Go only knows the name of the type when the field is not a pointer.
  const reader = new Reader(text, field.type.isPointer ? undefined : field.type.message);
  const value = reader.value(field.type, owner, node, [], undefined);
  if (reader.error !== undefined) throw reader.error;
  return value;
}

type Path = readonly string[];

const fieldNames = new WeakMap<MessageType, ReadonlyMap<string, FieldType>>();

/** Letters that Go takes for the same. JavaScript does the rest with `toLowerCase`. */
const foldCase = (name: string): string => name.replaceAll('ſ', 's').toLowerCase();

/** The fields by name and by name in lower case, also those that come from nested messages. */
function fieldNamesOf(type: MessageType): ReadonlyMap<string, FieldType> {
  let names = fieldNames.get(type);
  if (names === undefined) {
    const known = new Map<string, FieldType>();
    const add = (name: string, field: FieldType): void => {
      if (!known.has(name)) known.set(name, field);
    };
    const fields = flatFields(type);
    for (const field of fields) add(jsonNameOf(field), field);
    for (const field of fields) add(foldCase(jsonNameOf(field)), field);
    names = known;
    fieldNames.set(type, names);
  }
  return names;
}

const flatFields = (type: MessageType): readonly FieldType[] =>
  type.fields.flatMap((field) =>
    field.name === '' && field.type.message !== undefined ? flatFields(field.type.message) : [field],
  );

/** Go has one field for a whole `oneof`, and its name is the end of the name of the type. */
const jsonNameOf = (field: FieldType): string =>
  field.isOneof ? field.type.goType.slice(field.type.goType.lastIndexOf('_') + 1) : field.name;

class Reader {
  readonly #text: string;
  readonly #root: string;
  /** The first value with a wrong type. Go goes on after it. */
  error: ArgoError | undefined;

  constructor(text: string, root: MessageType | undefined) {
    this.#text = text;
    this.#root = root === undefined ? '' : root.goType.slice(root.goType.lastIndexOf('.') + 1);
  }

  #fail(message: string): void {
    this.error ??= new ArgoError('INVALID_ARGUMENT', message);
  }

  #mismatch(node: JsonNode, path: Path, goType: string, detail = ''): undefined {
    const value =
      node.kind === 'number' && detail === '' && isIntegerType(goType) ? `number ${node.literal}` : node.kind;
    const place = path.map((token) => token.replaceAll('~', '~0').replaceAll('/', '~1')).join('.');
    const isIndex = /(?:^|\.)[0-9]+$/.test(place);
    const target =
      path.length === 0 ? 'Go value' : `${isIndex ? '' : 'Go struct field '}${this.#root}.${place}`;
    this.#fail(`json: cannot unmarshal ${value} into ${target} of type ${goType}${detail}`);
  }

  /** Reads an object into `target`, which may already have fields when a key is repeated. */
  message(type: MessageType, node: JsonNode, path: Path, target: JsonObject): JsonObject {
    if (node.kind === 'null') return target;
    if (node.kind !== 'object') {
      this.#mismatch(node, path, type.goType);
      return target;
    }
    const names = fieldNamesOf(type);
    for (const [key, item] of node.entries) {
      const field = names.get(key) ?? names.get(foldCase(key));
      if (field === undefined) continue;
      const inner = [...path, key];
      if (field.isOneof) {
        if (item.kind !== 'null') this.#mismatch(item, inner, field.type.goType);
        continue;
      }
      const value = this.value(field.type, type, item, inner, target[field.name]);
      if (value === undefined) delete target[field.name];
      else target[field.name] = value;
    }
    return target;
  }

  /** Reads a value; `undefined` stands for a nil pointer. `previous` is the value of the same key before. */
  value(type: TypeRef, owner: MessageType, node: JsonNode, path: Path, previous: unknown): unknown {
    if (node.kind === 'null' && type.isPointer) return undefined;
    switch (type.kind) {
      case 'string':
      case 'bool':
        if (node.kind === type.kind) return node.value;
        break;
      case 'int32':
      case 'int64':
      case 'uint64':
        if (node.kind === 'number') return this.#integer(node, type, path) ?? previous;
        break;
      case 'bytes':
        return orElse(this.#bytes(node, type, owner, path), previous);
      case 'time':
      case 'microtime':
        return orElse(this.#time(node, type), previous);
      case 'intstr':
        return this.#intOrString(node) ?? previous ?? 0;
      case 'raw':
      case 'override':
        return parseJson(this.#text.slice(node.start, node.end));
      case 'list':
        return this.#list(node, type, owner, path, previous);
      case 'map':
        return this.#map(node, type, owner, path, previous);
      default:
        return this.#nested(type, node, path, previous);
    }
    if (node.kind !== 'null') this.#mismatch(node, path, type.goType);
    return previous;
  }

  #nested(type: TypeRef, node: JsonNode, path: Path, previous: unknown): unknown {
    if (type.message === undefined) return previous;
    return this.message(type.message, node, path, (previous as JsonObject | undefined) ?? {});
  }

  #integer(
    node: JsonNode & { kind: 'number' },
    type: Pick<TypeRef, 'kind' | 'goType'>,
    path: Path,
  ): number | bigint | undefined {
    const isPlain =
      /^-?[0-9]+$/.test(node.literal) && (type.kind !== 'uint64' || !node.literal.startsWith('-'));
    // Longer literals are out of range anyway, and slow to read.
    const value = isPlain && node.literal.length < 25 ? BigInt(node.literal) : undefined;
    const bits = type.kind === 'int32' ? 32 : 64;
    const isInRange =
      value !== undefined &&
      value === (type.kind === 'uint64' ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value));
    return isInRange ? toExactNumber(value) : this.#mismatch(node, path, type.goType);
  }

  #bytes(node: JsonNode, type: TypeRef, owner: MessageType, path: Path): unknown {
    let bytes: Uint8Array;
    if (node.kind === 'null') return null;
    if (node.kind === 'string') {
      const position = base64Error(node.value);
      if (position !== undefined)
        return this.#mismatch(node, path, type.goType, `: illegal base64 data at input byte ${position}`);
      bytes = Buffer.from(node.value, 'base64');
    } else if (node.kind === 'array') {
      bytes = Uint8Array.from(node.items, (item, i) => this.#byte(item, [...path, String(i)]));
    } else {
      return this.#mismatch(node, path, type.goType);
    }
    return owner.hasTextBytes ? Buffer.from(bytes).toString('base64') : new Uint8Array(bytes);
  }

  #byte(node: JsonNode, path: Path): number {
    if (node.kind === 'null') return 0;
    if (node.kind === 'number' && /^[0-9]{1,3}$/.test(node.literal) && Number(node.literal) < 256)
      return Number(node.literal);
    this.#mismatch(node, path, 'uint8');
    return 0;
  }

  #time(node: JsonNode, type: TypeRef): string | null | undefined {
    if (node.kind === 'null') return null;
    if (node.kind !== 'string') return this.#mismatch(node, [], 'string');
    try {
      parseTimestamp(node.value, type.kind === 'microtime' ? RFC3339_MICRO : undefined);
      return node.value;
    } catch (error) {
      this.#fail(errorMessage(error));
      return undefined;
    }
  }

  #intOrString(node: JsonNode): unknown {
    if (node.kind === 'string') return node.value;
    if (node.kind === 'number') return this.#integer(node, { kind: 'int32', goType: 'int32' }, []);
    return node.kind === 'null' ? undefined : this.#mismatch(node, [], 'int32');
  }

  #list(node: JsonNode, type: TypeRef, owner: MessageType, path: Path, previous: unknown): unknown {
    const { item } = type;
    if (node.kind === 'null' || item === undefined) return undefined;
    if (node.kind !== 'array') return this.#mismatch(node, path, type.goType) ?? previous;
    // Go fills the list that is there already, so parts of old items can stay.
    const old = Array.isArray(previous) ? previous : [];
    return node.items.map((one, i) => this.value(item, owner, one, [...path, String(i)], old[i]) ?? null);
  }

  #map(node: JsonNode, type: TypeRef, owner: MessageType, path: Path, previous: unknown): unknown {
    const { item } = type;
    if (node.kind === 'null' || item === undefined) return undefined;
    if (node.kind !== 'object') return this.#mismatch(node, path, type.goType) ?? previous;
    const entries: JsonObject = { ...(previous as JsonObject | undefined) };
    for (const [key, one] of node.entries)
      setOwn(entries, key, this.value(item, owner, one, [...path, key], undefined) ?? null);
    return entries;
  }
}

/** What was there before when a value has the wrong type; `null` is a value. */
const orElse = (value: unknown, previous: unknown): unknown => (value === undefined ? previous : value);

const isIntegerType = (goType: string): boolean => /^u?int[0-9]+$/.test(goType);

/** Position of the first wrong character, counted as Go does, or nothing when the text is valid base64. */
function base64Error(text: string): number | undefined {
  if (/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return undefined;
  const chars = [...text]
    .map((char, index) => ({ char, index }))
    .filter(({ char }) => !'\r\n'.includes(char));
  const wrong = chars.findIndex(({ char }) => !/^[A-Za-z0-9+/]$/.test(char));
  const length = Buffer.byteLength(text);
  if (wrong === -1) return chars.length % 4 === 0 ? undefined : length - (chars.length % 4);
  const at = chars[wrong]?.index ?? 0;
  const place = wrong % 4;
  if (chars[wrong]?.char !== '=' || place < 2) return at;
  const padding = place === 2 ? 2 : 1;
  const next = chars[wrong + 1];
  if (padding === 2 && next?.char !== '=') return next === undefined ? length : at;
  return chars[wrong + padding]?.index;
}
