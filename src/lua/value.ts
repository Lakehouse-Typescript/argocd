/** Lua values and tables. */

import { chargeBytes, chargeSteps, LONG_STRING } from './limits.ts';
import { formatNumber } from './number.ts';
import type { LuaThread } from './thread.ts';

/**
 * A Lua value. `nil` is `undefined`. Strings are "binary strings": every UTF-16 unit is one byte, as Lua strings are
 * byte sequences; {@link toLuaString} and {@link fromLuaString} convert.
 */
export type LuaValue =
  undefined | boolean | number | string | LuaTable | LuaFunction | LuaUserData | LuaThread;

/** A library function. Arguments are read with `L.arg(n)`, results are pushed; the return value is their count. */
export type Builtin = (L: LuaThread) => number;

/** A compiled function body; see compiler.ts. */
export interface FunctionProto {
  sourceName: string;
  lineDefined: number;
  lastLineDefined: number;
  numUpvalues: number;
  numParameters: number;
  /** Accepts extra arguments. */
  isVararg: boolean;
  /** Fills the local `arg` with a table of the extra arguments (Lua 5.0 style; only when `...` is not used). */
  needsArg: boolean;
  /** Registers as counted by gopher-lua, which decides when a deep recursion overflows. */
  numUsedRegisters: number;
  /** Registers that the code really uses. */
  frameSize: number;
  /** The code can read a register it has not set, so registers must be cleared where gopher-lua does it. */
  clearsRegisters: boolean;
  code: Int32Array;
  constants: LuaValue[];
  prototypes: FunctionProto[];
  /** Source line of each instruction. */
  lines: Int32Array;
  locals: LocalInfo[];
  /** Name of the called function by program counter, for error messages. */
  callNames: Map<number, string>;
  upvalueNames: string[];
  /** Inline cache: for each instruction with a constant string key, the entry index where it was last found. */
  cache: Int32Array;
}

/** Debug information of a local variable. */
export interface LocalInfo {
  name: string;
  startPc: number;
  endPc: number;
}

/** A captured variable: an alias of a register while its function runs, a copy afterwards. */
export class Upvalue {
  next: Upvalue | null = null;
  registers: LuaValue[] | null;
  index: number;
  value: LuaValue = undefined;

  constructor(registers: LuaValue[] | null, index: number) {
    this.registers = registers;
    this.index = index;
  }

  get(): LuaValue {
    return this.registers === null ? this.value : this.registers[this.index];
  }

  set(value: LuaValue): void {
    if (this.registers === null) {
      this.value = value;
    } else {
      this.registers[this.index] = value;
    }
  }

  close(): void {
    if (this.registers !== null) {
      this.value = this.registers[this.index];
      this.registers = null;
    }
  }
}

/** A function value: either a compiled Lua function or a library function. */
export class LuaFunction {
  readonly proto: FunctionProto | null;
  readonly builtin: Builtin | null;
  env: LuaTable | null;
  readonly upvalues: Upvalue[];

  constructor(
    proto: FunctionProto | null,
    builtin: Builtin | null,
    env: LuaTable | null,
    upvalues: Upvalue[],
  ) {
    this.proto = proto;
    this.builtin = builtin;
    this.env = env;
    this.upvalues = upvalues;
  }
}

const NO_UPVALUES: Upvalue[] = [];

/** Wraps a library function. */
export function builtinFunction(builtin: Builtin): LuaFunction {
  return new LuaFunction(null, builtin, null, NO_UPVALUES);
}

/** An opaque host value. */
export class LuaUserData {
  value: unknown;
  metatable: LuaTable | undefined = undefined;

  constructor(value: unknown) {
    this.value = value;
  }
}

/** Array indices from here on live in the hash part, as in gopher-lua. */
export const MAX_ARRAY_INDEX = 67108864;

/** Tables with more keys than this get a hash index; smaller ones are searched linearly. */
const LINEAR_KEYS = 8;

/** Fills a table on first use; see {@link LuaTable.lazy}. */
export interface LazySource {
  load(table: LuaTable): void;
}

/**
 * A table with gopher-lua's layout: an array part for the keys 1, 2, … and a hash part that remembers insertion
 * order. A removed key keeps its place in that order, so assigning it again does not move it to the end.
 */
export class LuaTable {
  metatable: LuaTable | undefined = undefined;
  /** The array part; may contain holes and trailing nils, which `#` and `table.insert` treat like gopher-lua. */
  array: LuaValue[];
  /** Hash part: keys in insertion order with their values; a removed entry has the value nil. */
  keys: LuaValue[];
  values: LuaValue[];
  private index: Map<LuaValue, number> | null = null;
  /** Number of keys that are long strings. */
  private longKeys = 0;
  /** Content that has not been converted yet. Read through {@link prepare}. */
  source: LazySource | null = null;
  /** Where the last iteration step ended, so that the next one does not have to search the key. */
  private cursor = -1;

  constructor(array: LuaValue[] = [], keys: LuaValue[] = [], values: LuaValue[] = []) {
    this.array = array;
    this.keys = keys;
    this.values = values;
  }

  /** A table whose content is produced on first use. */
  static lazy(source: LazySource): LuaTable {
    const table = new LuaTable();
    table.source = source;
    return table;
  }

  /** Converts pending content. Must run before any direct access to the fields. */
  prepare(): void {
    const source = this.source;
    if (source !== null) {
      this.source = null;
      source.load(this);
    }
  }

  /** Position of a hash key, or -1. */
  find(key: LuaValue): number {
    const keys = this.keys;
    if (typeof key === 'string' && key.length >= LONG_STRING) {
      // JavaScript's hash of a long string depends on its length only, so it may be compared with every long key.
      chargeSteps((key.length >> 3) * (this.longKeys + 1));
    }
    if (keys.length <= LINEAR_KEYS) {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] === key) {
          return i;
        }
      }
      return -1;
    }
    let index = this.index;
    if (index === null) {
      index = new Map();
      for (let i = 0; i < keys.length; i++) {
        index.set(keys[i], i);
      }
      chargeBytes(keys.length * 32);
      chargeSteps(keys.length);
      this.index = index;
    }
    return index.get(key) ?? -1;
  }

  /** Reads without metamethods. */
  get(key: LuaValue): LuaValue {
    if (this.source !== null) {
      this.prepare();
    }
    if (typeof key === 'number' && key > 0 && key < MAX_ARRAY_INDEX && Number.isInteger(key)) {
      return key <= this.array.length ? this.array[key - 1] : undefined;
    }
    const at = this.find(key);
    return at < 0 ? undefined : this.values[at];
  }

  /** Reads a string key without metamethods. */
  getString(key: string): LuaValue {
    const at = this.findString(key);
    return at < 0 ? undefined : this.values[at];
  }

  /** Position of a string key in the hash part, or -1. */
  findString(key: string): number {
    if (this.source !== null) {
      this.prepare();
    }
    return this.find(key);
  }

  /** Writes a string key and returns its position in the hash part. */
  setString(key: string, value: LuaValue): number {
    const at = this.findString(key);
    if (at >= 0) {
      this.values[at] = value;
      return at;
    }
    return value === undefined ? 0 : this.add(key, value);
  }

  /** Reads an index of the array part. */
  getIndex(index: number): LuaValue {
    if (this.source !== null) {
      this.prepare();
    }
    return index > 0 && index <= this.array.length ? this.array[index - 1] : undefined;
  }

  /** Writes without metamethods. The caller has rejected nil and NaN keys. */
  set(key: LuaValue, value: LuaValue): void {
    if (this.source !== null) {
      this.prepare();
    }
    if (typeof key === 'number' && key > 0 && key < MAX_ARRAY_INDEX && Number.isInteger(key)) {
      this.setArray(key, value);
    } else {
      this.setHash(key, value);
    }
  }

  /** Writes an index, growing the array part with nils up to it. */
  setIndex(index: number, value: LuaValue): void {
    if (this.source !== null) {
      this.prepare();
    }
    if (index < 1 || index >= MAX_ARRAY_INDEX) {
      this.setHash(index, value);
    } else {
      this.setArray(index, value);
    }
  }

  private setArray(index: number, value: LuaValue): void {
    const array = this.array;
    const length = array.length;
    if (index <= length) {
      array[index - 1] = value;
      return;
    }
    const added = index - length;
    chargeBytes(added * 16);
    if (added > 1) {
      chargeSteps(added >>> 2);
      for (let i = length; i < index - 1; i++) {
        array.push(undefined);
      }
    }
    array.push(value);
  }

  /** Writes to the hash part. */
  setHash(key: LuaValue, value: LuaValue): void {
    if (this.source !== null) {
      this.prepare();
    }
    const at = this.find(key);
    if (at >= 0) {
      this.values[at] = value;
      return;
    }
    if (value !== undefined) {
      this.add(key, value);
    }
  }

  private add(key: LuaValue, value: LuaValue): number {
    chargeBytes(48);
    if (typeof key === 'string' && key.length >= LONG_STRING) {
      this.longKeys++;
    }
    const position = this.keys.length;
    this.keys.push(key);
    this.values.push(value);
    this.index?.set(key, position);
    return position;
  }

  /** `#table` without `__len`: the position of the last non-nil element of the array part. */
  length(): number {
    if (this.source !== null) {
      this.prepare();
    }
    const array = this.array;
    let i = array.length;
    if (i > 0 && array[i - 1] === undefined) {
      while (i > 0 && array[i - 1] === undefined) {
        i--;
      }
      chargeSteps((array.length - i) >>> 2);
    }
    return i;
  }

  /** `table.insert(t, value)`. */
  append(value: LuaValue): void {
    if (value === undefined) {
      return;
    }
    const length = this.length();
    if (length < this.array.length) {
      this.array[length] = value;
    } else {
      chargeBytes(16);
      this.array.push(value);
    }
  }

  /** `table.insert(t, position, value)`. */
  insert(position: number, value: LuaValue): void {
    this.prepare();
    const array = this.array;
    if (position > array.length) {
      this.setIndex(position, value);
    } else if (position <= 0) {
      this.set(position, value);
    } else {
      chargeBytes(16);
      chargeSteps((array.length - position) >>> 3);
      array.splice(position - 1, 0, value);
    }
  }

  /** `table.remove(t, position)`; a position below 1 removes the last element. */
  remove(position: number): LuaValue {
    this.prepare();
    const array = this.array;
    const index = position - 1;
    if (array.length === 0 || index >= array.length) {
      return undefined;
    }
    if (index < 0 || index === array.length - 1) {
      return array.pop();
    }
    chargeSteps((array.length - index) >>> 3);
    return array.splice(index, 1)[0];
  }

  /**
   * Position of the entry after `position`, or -1 at the end. Positions below the array length are array elements,
   * the following ones hash entries.
   */
  nextPosition(position: number): number {
    const next = this.scan(position);
    this.cursor = next;
    return next;
  }

  private scan(position: number): number {
    const array = this.array;
    const values = this.values;
    let i = position + 1;
    const start = i;
    for (; i < array.length; i++) {
      if (array[i] !== undefined) {
        this.chargeScan(i - start);
        return i;
      }
    }
    const total = array.length + values.length;
    for (; i < total; i++) {
      if (values[i - array.length] !== undefined) {
        this.chargeScan(i - start);
        return i;
      }
    }
    this.chargeScan(i - start);
    return -1;
  }

  /** Key at a position returned by {@link nextPosition}. */
  keyAt(position: number): LuaValue {
    return position < this.array.length ? position + 1 : this.keys[position - this.array.length];
  }

  /** Value at a position returned by {@link nextPosition}. */
  valueAt(position: number): LuaValue {
    return position < this.array.length ? this.array[position] : this.values[position - this.array.length];
  }

  private chargeScan(skipped: number): void {
    if (skipped > 16) {
      chargeSteps(skipped >>> 2);
    }
  }

  /**
   * Position from which {@link nextPosition} continues for a key given by the script. Mirrors gopher-lua, including
   * what it does for a key that is not in the table: it continues after the first hash entry.
   */
  positionOf(key: LuaValue): number {
    if (this.source !== null) {
      this.prepare();
    }
    if (key === undefined) {
      return -1;
    }
    if (this.cursor >= 0 && this.keyAt(this.cursor) === key) {
      return this.cursor;
    }
    if (typeof key === 'number' && key > 0 && key < MAX_ARRAY_INDEX && Number.isInteger(key)) {
      if (key <= this.array.length) {
        return key - 1;
      }
      if (this.array.length === 0) {
        return -1;
      }
    }
    return this.array.length + Math.max(this.find(key), 0);
  }
}

/** Name of the value's type, as `type()` returns it. */
export function typeName(value: LuaValue): string {
  switch (typeof value) {
    case 'undefined':
      return 'nil';
    case 'boolean':
    case 'number':
    case 'string':
      return typeof value;
    default:
      if (value instanceof LuaTable) {
        return 'table';
      }
      if (value instanceof LuaFunction) {
        return 'function';
      }
      return value instanceof LuaUserData ? 'userdata' : 'thread';
  }
}

const addresses = new WeakMap<object, string>();
let nextAddress = 0xc000100000;

/** `tostring` without metamethods. Objects get a made-up address that stays the same for their lifetime. */
export function valueToString(value: LuaValue): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
      return formatNumber(value);
    case 'undefined':
      return 'nil';
    case 'boolean':
      return value ? 'true' : 'false';
    default: {
      let address = addresses.get(value);
      if (address === undefined) {
        address = `0x${nextAddress.toString(16)}`;
        nextAddress += 64;
        addresses.set(value, address);
      }
      return `${typeName(value)}: ${address}`;
    }
  }
}

const NON_ASCII = /[^\x00-\x7f]/;

/** Converts a JavaScript string to a Lua string holding its UTF-8 bytes. */
export function toLuaString(text: string): string {
  return NON_ASCII.test(text) ? Buffer.from(text, 'utf8').toString('latin1') : text;
}

/** Converts a Lua string to JavaScript. Every byte that is not part of valid UTF-8 becomes U+FFFD, as in Go. */
export function fromLuaString(bytes: string): string {
  if (!NON_ASCII.test(bytes)) {
    return bytes;
  }
  return Buffer.from(toValidUtf8(bytes), 'latin1').toString('utf8');
}

/** Replaces every byte that is not part of valid UTF-8 by the encoding of U+FFFD. */
export function toValidUtf8(bytes: string): string {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; ) {
    const size = utf8SequenceLength(bytes, i);
    if (size === 0) {
      parts.push(bytes.slice(start, i));
      i++;
      start = i;
    } else {
      i += size;
    }
  }
  if (parts.length === 0) {
    return bytes;
  }
  parts.push(bytes.slice(start));
  return parts.join('\xef\xbf\xbd');
}

/** Length of the valid UTF-8 sequence at `at`, or 0 when the byte does not start one. */
export function utf8SequenceLength(bytes: string, at: number): number {
  const first = bytes.charCodeAt(at);
  if (first < 0x80) {
    return 1;
  }
  const size =
    first >= 0xc2 && first < 0xe0
      ? 2
      : first >= 0xe0 && first < 0xf0
        ? 3
        : first >= 0xf0 && first < 0xf5
          ? 4
          : 0;
  if (size === 0 || at + size > bytes.length) {
    return 0;
  }
  const second = bytes.charCodeAt(at + 1);
  const low = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const high = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (second < low || second > high) {
    return 0;
  }
  for (let i = 2; i < size; i++) {
    const next = bytes.charCodeAt(at + i);
    if (next < 0x80 || next > 0xbf) {
      return 0;
    }
  }
  return size;
}
