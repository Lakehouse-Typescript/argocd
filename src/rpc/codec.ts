/**
 * Converts messages between the protobuf wire format and plain objects.
 *
 * The objects look as if the original had written the message to JSON and the text was parsed again: JSON names, times
 * as RFC 3339 texts, embedded JSON as JSON. So the rest of the code never sees protobuf.
 */
import { ArgoError } from '../errors.ts';
import { isObject, type JsonObject, parseJson, setOwn, sortedKeys, stringifyJson } from '../json/index.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';
import type { FieldType, MessageType, TypeRef } from './schema.ts';
import {
  isZeroTime,
  microtimeText,
  parseTimestamp,
  RFC3339_MICRO,
  type Timestamp,
  timeText,
} from './time.ts';
import { DELIMITED, VARINT, WireReader, WireWriter } from './wire.ts';

/**
 * How deeply arrays and objects may nest inside a field that holds JSON. Go allows 10,000 levels, but functions that
 * walk such values would then overflow the JavaScript stack.
 */
export const MAX_JSON_DEPTH = 1000;

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** What encoding and decoding need to know about a type, worked out once. */
interface Plan {
  /** Name of the Go type without its package. */
  readonly name: string;
  /** Position of the field by number. */
  readonly positions: ReadonlyMap<number, number>;
  readonly required: readonly number[];
  /** The fields that are sent, highest number first, because messages are written backwards. */
  readonly backwards: readonly FieldType[];
  /** The encoding of a message without any value. Go always sends most fields of the API objects. */
  empty: Buffer | undefined;
}

const plans = new WeakMap<MessageType, Plan>();

function planOf(type: MessageType): Plan {
  let plan = plans.get(type);
  if (plan === undefined) {
    const sent = type.fields.filter((field) => field.number > 0);
    plan = {
      name: type.goType.slice(type.goType.lastIndexOf('.') + 1),
      positions: new Map(sent.map((field) => [field.number, type.fields.indexOf(field)])),
      required: sent.filter((field) => field.isRequired).map((field) => type.fields.indexOf(field)),
      backwards: sent.toSorted((a, b) => b.number - a.number),
      empty: undefined,
    };
    plans.set(type, plan);
  }
  return plan;
}

const missingField = (field: FieldType | undefined): ArgoError =>
  invalid(`proto: required field "${field?.protoName}" not set`);

const wireTypeOf = (type: TypeRef): number => {
  switch (type.kind) {
    case 'bool':
    case 'int32':
    case 'int64':
    case 'uint64':
      return VARINT;
    default:
      return DELIMITED;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Decoding

/**
 * The values of a message by position of the field. A nested message is held the same way until the end, because the
 * wire may have it in several parts that belong together.
 */
type Slots = unknown[];

/**
 * Decodes a message. Unknown fields are ignored. Throws INVALID_ARGUMENT.
 *
 * @param isExact Return integers that are too long for a number as `bigint` rather than rounded.
 */
export function decode(type: MessageType, bytes: Uint8Array, isExact = true): JsonObject {
  const slots: Slots = [];
  readMessage(new WireReader(bytes, isExact), type, slots);
  return build(type, slots, {});
}

/** Reads fields until the end of the reader. */
function readMessage(reader: WireReader, type: MessageType, slots: Slots): void {
  const plan = planOf(type);
  const seen = plan.required.length > 0 ? new Set<number>() : undefined;
  while (reader.position < reader.end) {
    const start = reader.position;
    const position = plan.positions.get(reader.tag(plan.name));
    const field = position === undefined ? undefined : type.fields[position];
    if (position === undefined || field === undefined) {
      reader.skip(start);
      continue;
    }
    seen?.add(position);
    slots[position] = readField(reader, field, type, slots[position]);
    if (field.isOneof) clearSiblings(type, slots, position);
  }
  const missing = plan.required.find((position) => seen?.has(position) !== true);
  if (missing !== undefined) throw missingField(type.fields[missing]);
}

function clearSiblings(type: MessageType, slots: Slots, keep: number): void {
  type.fields.forEach((field, i) => {
    if (field.isOneof && i !== keep) slots[i] = undefined;
  });
}

/** Reads one field; `previous` is what the message has for it so far. */
function readField(reader: WireReader, field: FieldType, owner: MessageType, previous: unknown): unknown {
  const { type } = field;
  const { item } = type;
  if (type.kind === 'list' && item !== undefined) return readItems(reader, field, item, owner, previous);
  if (reader.wireType !== wireTypeOf(type)) throw wrongWireType(reader, field);
  if (type.kind === 'map' && item !== undefined) return readEntry(reader, item, owner, previous);
  return readValue(reader, type, owner, field.isOneof ? undefined : previous);
}

function wrongWireType(reader: WireReader, field: FieldType): ArgoError {
  // Go has the name of the struct field here, which nearly always differs from this one only in the first letter.
  const name = field.protoName.slice(0, 1).toUpperCase() + field.protoName.slice(1);
  return invalid(`proto: wrong wireType = ${reader.wireType} for field ${name}`);
}

function readItems(
  reader: WireReader,
  field: FieldType,
  item: TypeRef,
  owner: MessageType,
  previous: unknown,
): unknown[] {
  const items: unknown[] = Array.isArray(previous) ? previous : [];
  if (reader.wireType === wireTypeOf(item)) {
    items.push(toJsonValue(item, readValue(reader, item, owner, undefined)));
    return items;
  }
  if (reader.wireType !== DELIMITED) throw wrongWireType(reader, field);
  // Numbers may also come packed into one byte string.
  const stop = reader.delimited();
  while (reader.position < stop) items.push(readValue(reader, item, owner, undefined));
  return items;
}

function readEntry(reader: WireReader, item: TypeRef, owner: MessageType, previous: unknown): JsonObject {
  const entries = isObject(previous) ? previous : {};
  // The code that Go generates does not check that key and value end where the entry ends.
  const stop = reader.delimited();
  let key = '';
  let value: unknown = item.kind === 'bytes' ? new Uint8Array() : undefined;
  while (reader.position < stop) {
    const start = reader.position;
    const number = reader.entryTag();
    if (number === 1) key = reader.text();
    else if (number === 2) value = readValue(reader, item, owner, undefined);
    else reader.skip(start, stop);
  }
  reader.position = stop;
  setOwn(entries, key, toJsonValue(item, value));
  return entries;
}

/** Reads a value without its tag. Nested messages come as slots, for {@link toJsonValue}. */
function readValue(reader: WireReader, type: TypeRef, owner: MessageType, previous: unknown): unknown {
  switch (type.kind) {
    case 'string':
      return reader.text();
    case 'bool':
      return reader.bool();
    case 'int32':
      return reader.int32();
    case 'int64':
      return reader.int64();
    case 'uint64':
      return reader.uint64();
    case 'bytes': {
      const bytes = reader.bytes();
      // A copy, so that the value does not keep the whole message in memory.
      return owner.hasTextBytes ? bytes.toString('base64') : new Uint8Array(bytes);
    }
    default:
      break;
  }
  const isTime = type.kind === 'time' || type.kind === 'microtime';
  const slots: Slots = Array.isArray(previous) && !isTime ? previous : [];
  if (type.message === undefined) return slots;
  const { end } = reader;
  reader.end = reader.delimited();
  readMessage(reader, type.message, slots);
  reader.end = end;
  return slots;
}

/** Turns what was read into the JSON value of a type; `undefined` gives the value of an empty Go variable. */
function toJsonValue(type: TypeRef, value: unknown): unknown {
  switch (type.kind) {
    case 'string':
      return value ?? '';
    case 'bool':
      return value ?? false;
    case 'int32':
    case 'int64':
    case 'uint64':
      return value ?? 0;
    case 'bytes':
    case 'list':
    case 'map':
      return value ?? null;
    default:
      break;
  }
  if (value === undefined && type.isPointer) return null;
  const slots: Slots = Array.isArray(value) ? value : [];
  switch (type.kind) {
    case 'time':
    case 'microtime': {
      if (slots.length === 0) return null;
      const time = { seconds: (slots[0] as number | bigint | undefined) ?? 0, nanos: Number(slots[1] ?? 0) };
      return type.kind === 'time' ? timeText(time) : microtimeText(time);
    }
    case 'intstr':
      return slots[0] === 1 ? (slots[2] ?? '') : (slots[1] ?? 0);
    case 'raw':
      return typeof slots[0] === 'string' && slots[0] !== '' ? parseEmbedded(slots[0]) : null;
    default:
      break;
  }
  const message = type.message === undefined ? {} : build(type.message, slots, {});
  if (type.kind === 'override') return overrideToJson(message);
  return type.kind === 'parameter' ? parameterToJson(message) : message;
}

/** Adds the fields of a message to an object, in the order and with the empty values of Go's JSON. */
function build(type: MessageType, slots: Slots, target: JsonObject): JsonObject {
  type.fields.forEach((field, i) => {
    const slot = slots[i];
    const { type: fieldType } = field;
    if (field.name === '') {
      const isPresent = slot !== undefined || !fieldType.isPointer;
      if (isPresent && fieldType.message !== undefined)
        build(fieldType.message, Array.isArray(slot) ? slot : [], target);
      return;
    }
    if (slot === undefined && field.omitEmpty && (fieldType.isPointer || fieldType.message === undefined))
      return;
    const value = toJsonValue(fieldType, slot);
    // Without a required field, the message could not be sent again.
    const canOmit = field.omitEmpty && !field.isRequired && !fieldType.isPointer;
    if (canOmit && fieldType.message === undefined && isEmpty(value)) return;
    if (field.omitZero && isEmpty(value)) return;
    target[field.name] = value;
  });
  return target;
}

function isEmpty(value: unknown): boolean {
  if (!value) return true;
  return value instanceof Uint8Array
    ? value.length === 0
    : isObject(value) && Object.keys(value).length === 0;
}

function parseEmbedded(text: string): unknown {
  if (nesting(text) > MAX_JSON_DEPTH) throw invalid('exceeded max depth');
  try {
    return parseJson(text);
  } catch (error) {
    // The message of the parser quotes the text, which may be secret.
    throw invalid(error instanceof SyntaxError ? 'invalid JSON in a field of the message' : String(error));
  }
}

/** The deepest nesting of arrays and objects in a JSON text. */
function nesting(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inText = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') inText = !inText;
    else if (inText) i += char === '\\' ? 1 : 0;
    else if (char === '[' || char === '{') deepest = Math.max(deepest, ++depth);
    else if (char === ']' || char === '}') depth--;
  }
  return deepest;
}

// ---------------------------------------------------------------------------------------------------------------
// Encoding

/** Encodes a message. Missing fields count as empty, others are ignored. Throws INVALID_ARGUMENT for a wrong type. */
export function encode(type: MessageType, message: object): Buffer {
  const writer = new WireWriter();
  writeMessage(writer, type, message as JsonObject);
  return writer.finish();
}

function writeMessage(writer: WireWriter, type: MessageType, message: JsonObject): void {
  for (const field of planOf(type).backwards) writeField(writer, field, message);
}

function writeField(writer: WireWriter, field: FieldType, message: JsonObject): void {
  const { type, number } = field;
  const { item } = type;
  const value = field.name === '' ? inlined(type, message) : message[field.name];
  if (type.kind === 'list' && item !== undefined) {
    const items = expectList(field, value ?? []);
    for (let i = items.length - 1; i >= 0; i--) writeItem(writer, field, item, number, items[i]);
  } else if (type.kind === 'map' && item !== undefined) {
    writeEntries(writer, field, item, value ?? {});
  } else if (value === undefined || (value === null && !holdsNull(field))) {
    if (field.isRequired && (type.isPointer || type.kind === 'bytes')) throw missingField(field);
    const isSentEmpty = type.message !== undefined || (type.kind !== 'bytes' && !field.skipZero);
    if (!type.isPointer && isSentEmpty) writeItem(writer, field, type, number, null);
  } else if (!(field.skipZero && !type.isPointer && type.message === undefined && isEmpty(value))) {
    writeItem(writer, field, type, number, value);
  }
}

/**
 * True when `null` is the value of the field and does not mean that there is none. {@link decode} gives it for a zero
 * time and for embedded JSON that is `null`, and leaves the field out when it was not sent.
 */
function holdsNull({ type, omitEmpty, isRequired }: FieldType): boolean {
  const canBeNull = type.kind === 'time' || type.kind === 'microtime' || type.kind === 'raw';
  return canBeNull && type.isPointer && (omitEmpty || isRequired);
}

/** The value of a field whose own fields belong to the outer object. */
function inlined(type: TypeRef, message: JsonObject): JsonObject | undefined {
  const isPresent =
    !type.isPointer || type.message?.fields.some((field) => message[field.name] !== undefined);
  return isPresent ? message : undefined;
}

function writeEntries(writer: WireWriter, field: FieldType, item: TypeRef, value: unknown): void {
  if (!isObject(value)) throw mismatch(field, 'an object', value);
  for (const key of sortedKeys(value).reverse()) {
    if (value[key] === undefined) continue;
    const before = writer.length;
    const entry = value[key];
    if (!(field.skipZero && item.kind === 'bytes' && isEmpty(entry)))
      writeItem(writer, field, item, 2, entry);
    writer.text(key);
    writer.tag(1, DELIMITED);
    writer.unsigned(writer.length - before);
    writer.tag(field.number, DELIMITED);
  }
}

/** Writes a value and its tag; `null` counts as empty. */
function writeItem(
  writer: WireWriter,
  field: FieldType,
  type: TypeRef,
  number: number,
  value: unknown,
): void {
  const isVarint = wireTypeOf(type) === VARINT;
  switch (type.kind) {
    case 'string':
      if (value !== null && typeof value !== 'string') throw mismatch(field, 'a string', value);
      writer.text(value ?? '');
      break;
    case 'bool':
      if (value !== null && typeof value !== 'boolean') throw mismatch(field, 'a boolean', value);
      writer.unsigned(value ? 1 : 0);
      break;
    case 'int32':
    case 'int64':
    case 'uint64':
      writer.integer(expectInteger(field, type, value ?? 0));
      break;
    case 'bytes':
      writer.bytes(expectBytes(field, value ?? ''));
      break;
    default:
      writeNested(writer, field, type, value);
  }
  writer.tag(number, isVarint ? VARINT : DELIMITED);
}

function writeNested(writer: WireWriter, field: FieldType, type: TypeRef, value: unknown): void {
  const { message } = type;
  if (message === undefined) return;
  const before = writer.length;
  if (type.kind === 'raw') {
    if (value !== null) {
      writer.text(stringifyJson(value));
      writer.tag(1, DELIMITED);
    }
  } else if (type.kind === 'time' || type.kind === 'microtime') {
    const time = expectTime(field, type, value);
    if (time !== undefined) writeMessage(writer, message, { ...time });
  } else if (type.kind === 'intstr') {
    const isText = typeof value === 'string';
    if (!isText) expectInteger(field, type, value ?? 0);
    writeMessage(writer, message, isText ? { type: 1, strVal: value } : { type: 0, intVal: value });
  } else if (value === null) {
    writer.raw(emptyMessage(message));
  } else if (isObject(value)) {
    writeMessage(writer, message, type.kind === 'override' ? overrideFromJson(value) : value);
  } else {
    throw mismatch(field, 'an object', value);
  }
  writer.unsigned(writer.length - before);
}

function emptyMessage(type: MessageType): Buffer {
  const plan = planOf(type);
  plan.empty ??= encode(type, {});
  return plan.empty;
}

function mismatch(field: FieldType, expected: string, value: unknown): ArgoError {
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  return invalid(`field ${field.name || field.protoName}: expected ${expected}, got ${actual}`);
}

function expectList(field: FieldType, value: unknown): unknown[] {
  if (!Array.isArray(value)) throw mismatch(field, 'an array', value);
  return value;
}

function expectInteger(field: FieldType, type: TypeRef, value: unknown): number | bigint {
  if (typeof value !== 'bigint' && !Number.isInteger(value)) throw mismatch(field, 'an integer', value);
  const integer = value as number | bigint;
  const bits = type.kind === 'int64' || type.kind === 'uint64' ? 64 : 32;
  const [lowest, highest] = type.kind === 'uint64' ? [0, 2 ** 64] : [-(2 ** (bits - 1)), 2 ** (bits - 1)];
  if (integer < lowest || integer >= highest)
    throw invalid(`field ${field.name}: ${integer} is out of range`);
  return integer;
}

function expectBytes(field: FieldType, value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value !== 'string') throw mismatch(field, 'bytes', value);
  return Buffer.from(value, 'base64');
}

/** Reads a time with the precision that is sent; `undefined` for the zero time. */
function expectTime(field: FieldType, type: TypeRef, value: unknown): Timestamp | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'string') throw mismatch(field, 'a time', value);
  const isMicro = type.kind === 'microtime';
  let time: Timestamp;
  try {
    time = isMicro ? parseTimestamp(value, RFC3339_MICRO) : parseTimestamp(value);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', `field ${field.name}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (isZeroTime(time)) return undefined;
  return { seconds: time.seconds, nanos: isMicro ? time.nanos - (time.nanos % 1000) : 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Types with a JSON format of their own

const IGNORE_RULES = ['jsonPointers', 'jqPathExpressions', 'managedFieldsManagers'] as const;

/** `v1alpha1.ResourceOverride`: two of its fields are YAML texts in JSON. */
function overrideToJson(message: JsonObject): JsonObject {
  const known = message.KnownTypeFields;
  return {
    ...(message.HealthLua !== '' && { 'health.lua': message.HealthLua }),
    ...(message.UseOpenLibs === true && { 'health.lua.useOpenLibs': true }),
    ...(message.Actions !== '' && { actions: message.Actions }),
    ignoreDifferences: stringifyYaml(message.IgnoreDifferences),
    ignoreResourceUpdates: stringifyYaml(message.IgnoreResourceUpdates),
    ...(known !== null && { knownTypeFields: known }),
  };
}

function overrideFromJson(value: JsonObject): JsonObject {
  return {
    HealthLua: value['health.lua'],
    UseOpenLibs: value['health.lua.useOpenLibs'],
    Actions: value.actions,
    IgnoreDifferences: ignoreRules(value.ignoreDifferences),
    IgnoreResourceUpdates: ignoreRules(value.ignoreResourceUpdates),
    KnownTypeFields: value.knownTypeFields,
  };
}

function ignoreRules(yaml: unknown): JsonObject {
  const rules = typeof yaml === 'string' ? parseYaml(yaml) : undefined;
  return isObject(rules) ? Object.fromEntries(IGNORE_RULES.map((name) => [name, rules[name]])) : {};
}

/** `v1alpha1.ApplicationSourcePluginParameter`: sorted names, and empty lists and maps instead of `null`. */
const parameterToJson = ({ name, string, map, array }: JsonObject): JsonObject => ({
  ...(array !== undefined && { array: array ?? [] }),
  ...(map !== undefined && { map: map ?? {} }),
  name: name ?? '',
  ...(string !== undefined && string !== null && { string }),
});

// ---------------------------------------------------------------------------------------------------------------
// JSON

/** One field of a JSON object. */
interface JsonField {
  readonly field: FieldType;
  /** The quoted name with the colon. */
  readonly prefix: string;
}

const jsonFields = new WeakMap<MessageType, readonly JsonField[]>();

/** The fields of the JSON object, also those that come from nested messages, but none that are never sent. */
function jsonFieldsOf(type: MessageType): readonly JsonField[] {
  let fields = jsonFields.get(type);
  if (fields === undefined) {
    fields = type.fields.flatMap((field) => {
      if (field.name === '' && field.type.message !== undefined) return jsonFieldsOf(field.type.message);
      return field.number === 0 ? [] : [{ field, prefix: `${JSON.stringify(field.name)}:` }];
    });
    jsonFields.set(type, fields);
  }
  return fields;
}

/**
 * Writes a message as Go's `encoding/json` does after the message was sent over gRPC: fields in the order of the Go
 * struct, with the empty fields that Go writes. Throws INVALID_ARGUMENT when a value has the wrong type.
 */
export function toJson(type: MessageType, message: object): string {
  let text = '';
  for (const { field, prefix } of jsonFieldsOf(type)) {
    const value = fieldJson(field, (message as JsonObject)[field.name]);
    if (value !== undefined) text += text === '' ? prefix + value : `,${prefix}${value}`;
  }
  return `{${text}}`;
}

/**
 * The JSON of a value deep inside a message, found by its JSON names. An empty value is there, too; the result is only
 * `undefined` when a message on the way to it is missing. Throws like {@link toJson}.
 */
export function valueToJson(type: MessageType, message: object, path: readonly string[]): string | undefined {
  const [name, ...rest] = path;
  const field = jsonFieldsOf(type).find((one) => one.field.name === name)?.field;
  if (field === undefined) throw new ArgoError('INTERNAL', `${type.id} has no field ${name}`);
  const value = (message as JsonObject)[field.name] ?? null;
  if (rest.length === 0)
    return value === null && field.type.isPointer ? 'null' : valueJson(field, field.type, value);
  if (field.type.message === undefined || (value === null && field.type.isPointer)) return undefined;
  return valueToJson(field.type.message, value ?? {}, rest);
}

/** The JSON of a field, or nothing when Go leaves the field out. */
function fieldJson(field: FieldType, value: unknown): string | undefined {
  const { type, omitEmpty } = field;
  const isMissing = value === undefined || (value === null && !holdsNull(field));
  if (isMissing && (type.isPointer || type.kind === 'bytes')) return omitEmpty ? undefined : 'null';
  const canOmit = omitEmpty && !type.isPointer && type.message === undefined;
  if (canOmit && isEmpty(value)) return undefined;
  const text = valueJson(field, type, value ?? null);
  if ((canOmit && text === 'null') || (field.omitZero && (text === 'null' || text === '{}')))
    return undefined;
  return text;
}

function valueJson(field: FieldType, type: TypeRef, value: unknown): string {
  switch (type.kind) {
    case 'string':
      if (value !== null && typeof value !== 'string') throw mismatch(field, 'a string', value);
      return stringifyJson(value ?? '');
    case 'bool':
      if (value !== null && typeof value !== 'boolean') throw mismatch(field, 'a boolean', value);
      return value ? 'true' : 'false';
    case 'int32':
    case 'int64':
    case 'uint64':
      return String(expectInteger(field, type, value ?? 0));
    case 'intstr':
      return typeof value === 'string'
        ? stringifyJson(value)
        : String(expectInteger(field, type, value ?? 0));
    case 'bytes':
      return `"${Buffer.from(expectBytes(field, value ?? '')).toString('base64')}"`;
    case 'raw':
      return stringifyJson(value);
    case 'time':
    case 'microtime':
      return timeJson(field, type, value);
    case 'list':
      return listJson(field, type, expectList(field, value ?? []));
    case 'map':
      return entriesJson(field, type, value ?? {});
    default:
      break;
  }
  const message = value ?? {};
  if (type.message === undefined || !isObject(message)) throw mismatch(field, 'an object', value);
  if (type.kind === 'message') return toJson(type.message, message);
  // These two have a format of their own and are rare, so they take the long way.
  const sent = encode(type.message, type.kind === 'override' ? overrideFromJson(message) : message);
  const received = decode(type.message, sent);
  return type.kind === 'override' ? overrideText(received) : stringifyJson(parameterToJson(received));
}

const overrideText = (message: JsonObject): string =>
  `{${Object.entries(overrideToJson(message))
    .map(([key, value]) => `${JSON.stringify(key)}:${stringifyJson(value)}`)
    .join(',')}}`;

function timeJson(field: FieldType, type: TypeRef, value: unknown): string {
  const time = expectTime(field, type, value);
  if (time === undefined) return 'null';
  const text = type.kind === 'time' ? timeText(time) : microtimeText(time);
  return text === null ? 'null' : `"${text}"`;
}

function listJson(field: FieldType, { item }: TypeRef, items: readonly unknown[]): string {
  // An empty list is not sent, so the receiver has none at all.
  if (item === undefined || items.length === 0) return 'null';
  return `[${items.map((one) => valueJson(field, item, one ?? null)).join(',')}]`;
}

function entriesJson(field: FieldType, { item }: TypeRef, value: unknown): string {
  if (!isObject(value)) throw mismatch(field, 'an object', value);
  const keys = sortedKeys(value).filter((key) => value[key] !== undefined);
  if (item === undefined || keys.length === 0) return 'null';
  return `{${keys.map((key) => `${stringifyJson(key)}:${valueJson(field, item, value[key] ?? null)}`).join(',')}}`;
}
