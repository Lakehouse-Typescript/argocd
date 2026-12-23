/** The version objects sprig's `semver` gives to templates. */

import { compareVersions, parseVersion, SemverError, Version } from '../semver/index.ts';
import { defineFunction } from './functions.ts';
import { quote } from './strconv.ts';
import { toBytes } from './text.ts';
import {
  GoError,
  type GoField,
  type GoFunction,
  GoInt,
  GoNil,
  GoObject,
  GoSlice,
  type Value,
} from './values.ts';

const POINTER = '*semver.Version';
const STRUCT = 'semver.Version';

type Method = (version: VersionValue) => GoFunction;

function next(version: Version, major: bigint, minor: bigint, patch: bigint): VersionValue {
  const wrap = (value: bigint): bigint => BigInt.asUintN(64, value);
  return withPrefix(version, new Version(wrap(major), wrap(minor), wrap(patch)));
}

/** A changed copy keeps the `v` its original was written with. */
function withPrefix(from: Version, to: Version): VersionValue {
  const original = `${from.original.startsWith('v') ? 'v' : ''}${to}`;
  return new VersionValue(
    new Version(to.major, to.minor, to.patch, to.prerelease, to.metadata, original),
    STRUCT,
  );
}

function other(value: Value): Version {
  if (value instanceof VersionValue) return value.version;
  throw new GoError('runtime error: invalid memory address or nil pointer dereference');
}

function comparison(test: (order: number) => boolean): Method {
  return ({ version }) =>
    defineFunction(`${POINTER} -> bool`, (_, value) => test(compareVersions(version, other(value))));
}

/** Checks a new pre-release or metadata by parsing a version that has it. */
function validated(version: Version, prerelease: string, metadata: string, message: string): VersionValue {
  const { major, minor, patch } = version;
  const changed = new Version(major, minor, patch, prerelease, metadata);
  try {
    parseVersion(String(changed));
  } catch (error) {
    if (error instanceof SemverError) {
      throw new GoError(error.message === 'invalid semantic version' ? message : error.message);
    }
    throw error;
  }
  return withPrefix(version, changed);
}

function text(read: (version: Version) => string): Method {
  return ({ version }) => defineFunction(' -> string', () => read(version));
}

function number(read: (version: Version) => bigint): Method {
  return ({ version }) => defineFunction(' -> uint64', () => new GoInt('uint64', read(version)));
}

function bytes(read: (version: Version) => string): Method {
  return ({ version }) =>
    defineFunction(
      ' -> bytes',
      () =>
        new GoSlice(
          'uint8',
          Array.from(toBytes(read(version)), (byte) => new GoInt('uint8', byte)),
        ),
    );
}

const METHODS: ReadonlyMap<string, Method> = new Map([
  ['String', text(String)],
  ['Prerelease', text((v) => v.prerelease)],
  ['Metadata', text((v) => v.metadata)],
  ['Major', number((v) => v.major)],
  ['Minor', number((v) => v.minor)],
  ['Patch', number((v) => v.patch)],
  [
    'IncPatch',
    ({ version: v }) =>
      defineFunction(' -> semver.Version', () =>
        next(v, v.major, v.minor, v.prerelease === '' ? v.patch + 1n : v.patch),
      ),
  ],
  [
    'IncMinor',
    ({ version: v }) => defineFunction(' -> semver.Version', () => next(v, v.major, v.minor + 1n, 0n)),
  ],
  ['IncMajor', ({ version: v }) => defineFunction(' -> semver.Version', () => next(v, v.major + 1n, 0n, 0n))],
  [
    'SetPrerelease',
    ({ version: v }) =>
      defineFunction('string -> semver.Version', (_, prerelease) =>
        validated(v, prerelease, v.metadata, 'invalid prerelease string'),
      ),
  ],
  [
    'SetMetadata',
    ({ version: v }) =>
      defineFunction('string -> semver.Version', (_, metadata) =>
        validated(v, v.prerelease, metadata, 'invalid metadata string'),
      ),
  ],
  ['MarshalJSON', bytes((v) => `"${v}"`)],
  ['MarshalText', bytes(String)],
  ['Value', ({ version }) => defineFunction(' -> driver.Value', () => String(version))],
]);

/** The methods only a pointer has. */
const POINTER_METHODS: ReadonlyMap<string, Method> = new Map([
  ['Original', text((v) => v.original)],
  ['LessThan', comparison((order) => order < 0)],
  ['LessThanEqual', comparison((order) => order <= 0)],
  ['GreaterThan', comparison((order) => order > 0)],
  ['GreaterThanEqual', comparison((order) => order >= 0)],
  [
    'Equal',
    ({ version }) =>
      defineFunction(`${POINTER} -> bool`, (_, value) =>
        value instanceof GoNil ? false : compareVersions(version, other(value)) === 0,
      ),
  ],
  [
    'Compare',
    ({ version }) =>
      defineFunction(`${POINTER} -> int`, (_, value) => compareVersions(version, other(value))),
  ],
]);

/** A `*semver.Version`, or the plain struct that `IncMajor` and others return. */
export class VersionValue extends GoObject {
  readonly type: string;
  readonly version: Version;

  constructor(version: Version, type: typeof POINTER | typeof STRUCT = POINTER) {
    super();
    this.version = version;
    this.type = type;
  }

  override fields(): readonly GoField[] {
    const { major, minor, patch, prerelease, metadata, original } = this.version;
    return [
      { name: 'major', type: 'uint64', value: new GoInt('uint64', major) },
      { name: 'minor', type: 'uint64', value: new GoInt('uint64', minor) },
      { name: 'patch', type: 'uint64', value: new GoInt('uint64', patch) },
      { name: 'pre', type: 'string', value: prerelease },
      { name: 'metadata', type: 'string', value: metadata },
      { name: 'original', type: 'string', value: original },
    ];
  }

  override method(name: string): GoFunction | undefined {
    const method = METHODS.get(name) ?? (this.type === POINTER ? POINTER_METHODS.get(name) : undefined);
    return method?.(this);
  }

  override goString(): string {
    return String(this.version);
  }

  override goSyntax(): string {
    const { major, minor, patch, prerelease, metadata, original } = this.version;
    const hex = (value: bigint): string => `0x${value.toString(16)}`;
    const numbers = `major:${hex(major)}, minor:${hex(minor)}, patch:${hex(patch)}`;
    const strings = `pre:${quote(prerelease)}, metadata:${quote(metadata)}, original:${quote(original)}`;
    return `${this.type.replace('*', '&')}{${numbers}, ${strings}}`;
  }

  override toJson(): Value {
    return String(this.version);
  }

  /** Two pointers are equal when they are the same one. */
  override equals(value: GoObject): boolean {
    if (this.type === POINTER || !(value instanceof VersionValue)) return this === value;
    return (
      this.version.original === value.version.original && compareVersions(this.version, value.version) === 0
    );
  }
}
