/**
 * Semantic versions and version constraints with the rules of `Masterminds/semver` v3.4, which Argo CD uses for
 * Helm chart versions, for Git tags and in templates.
 *
 * Versions are coerced: `v1`, `1.2` and `01.2.3` are accepted. Constraints combine comparisons with a space or a
 * comma (and) and `||` (or), and know hyphen ranges, wildcards, `~` and `^`. A pre-release only satisfies a
 * constraint that mentions a pre-release itself.
 */

import { RE2JS } from 're2js';
import { ArgoError } from '../errors.ts';

/** Thrown for text that is not a version or a constraint; the message is the one of the Go library. */
export class SemverError extends ArgoError {
  constructor(message: string) {
    super('INVALID_ARGUMENT', message);
  }
}

const MAX_UINT64 = (1n << 64n) - 1n;
const IDENTIFIERS = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const VERSION = new RegExp(
  `^v?([0-9]+)(?:\\.([0-9]+))?(?:\\.([0-9]+))?(?:-(${IDENTIFIERS}))?(?:\\+(${IDENTIFIERS}))?$`,
);
const NUMERIC = /^[0-9]+$/;

/** Versions longer than this are refused; the longest real ones have a few dozen characters. */
const MAX_LENGTH = 4096;

/** A parsed version. */
export class Version {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  /** The pre-release identifiers, for example `rc.1`; empty for a release. */
  readonly prerelease: string;
  /** The build metadata after `+`. It does not take part in comparisons. */
  readonly metadata: string;
  /** The text the version was parsed from. */
  readonly original: string;

  constructor(
    major: bigint,
    minor: bigint,
    patch: bigint,
    prerelease = '',
    metadata = '',
    original?: string,
  ) {
    this.major = major;
    this.minor = minor;
    this.patch = patch;
    this.prerelease = prerelease;
    this.metadata = metadata;
    this.original = original ?? this.toString();
  }

  /** The normal form, for example `1.2.0-rc.1+build`. */
  toString(): string {
    const suffix = (this.prerelease && `-${this.prerelease}`) + (this.metadata && `+${this.metadata}`);
    return `${this.major}.${this.minor}.${this.patch}${suffix}`;
  }

  /** Negative when this version precedes `other`, positive when it follows, 0 when they are equal. */
  compare(other: Version): number {
    return compareVersions(this, other);
  }
}

function segment(text: string | undefined): bigint {
  const value = BigInt(text ?? 0);
  if (value > MAX_UINT64) {
    throw new SemverError(
      `error parsing version segment: strconv.ParseUint: parsing ${JSON.stringify(text)}: value out of range`,
    );
  }
  return value;
}

/** Parses a version. Throws a {@link SemverError}. */
export function parseVersion(text: string): Version {
  const match = text.length > MAX_LENGTH ? null : VERSION.exec(text);
  if (match === null) throw new SemverError('invalid semantic version');
  const [, major, minor, patch, prerelease = '', metadata = ''] = match;
  const version = new Version(segment(major), segment(minor), segment(patch), prerelease, metadata, text);
  if (prerelease.split('.').some((part) => NUMERIC.test(part) && part.length > 1 && part[0] === '0')) {
    throw new SemverError('version segment starts with 0');
  }
  return version;
}

/** Parses a version; `undefined` when the text is not one. */
export function tryParseVersion(text: string): Version | undefined {
  try {
    return parseVersion(text);
  } catch (error) {
    if (error instanceof SemverError) return undefined;
    throw error;
  }
}

function order<T extends string | bigint>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdentifier(a: string, b: string): number {
  if (a === b) return 0;
  if (a === '') return -1;
  if (b === '') return 1;
  const isNumber = (text: string): boolean => NUMERIC.test(text) && BigInt(text) <= MAX_UINT64;
  if (isNumber(a) && isNumber(b)) return BigInt(a) > BigInt(b) ? 1 : -1;
  if (!isNumber(a) && !isNumber(b)) return order(a, b);
  return isNumber(a) ? -1 : 1;
}

function comparePrerelease(a: string, b: string): number {
  if (a === b) return 0;
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const result = compareIdentifier(left[i] ?? '', right[i] ?? '');
    if (result !== 0) return result;
  }
  return 0;
}

/** Orders two versions by precedence; for `Array.prototype.sort`. */
export function compareVersions(a: Version, b: Version): number {
  const result = order(a.major, b.major) || order(a.minor, b.minor) || order(a.patch, b.patch);
  if (result !== 0 || a.prerelease === b.prerelease) return result;
  if (a.prerelease === '') return 1;
  if (b.prerelease === '') return -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

const PARTIAL =
  'v?([0-9|x|X|\\*]+)(\\.[0-9|x|X|\\*]+)?(\\.[0-9|x|X|\\*]+)?' +
  '(-([0-9A-Za-z\\-]+(\\.[0-9A-Za-z\\-]+)*))?' +
  '(\\+([0-9A-Za-z\\-]+(\\.[0-9A-Za-z\\-]+)*))?';
const OPERATORS = '=||!=|>|<|>=|=>|<=|=<|~|~>|\\^';

// These accept input that a backtracking engine would need exponential time for.
const SINGLE = RE2JS.compile(`^\\s*(${OPERATORS})\\s*(${PARTIAL})\\s*$`);
const RANGE = RE2JS.compile(`\\s*(${PARTIAL})\\s+-\\s+(${PARTIAL})\\s*`);
const FIND = RE2JS.compile(`(${OPERATORS})\\s*(${PARTIAL})`);
const VALID = RE2JS.compile(
  `^(\\s*(${OPERATORS})\\s*(${PARTIAL})\\s*)((?:\\s+|,\\s*)(${OPERATORS})\\s*(${PARTIAL})\\s*)*$`,
);

interface Comparison {
  readonly operator: string;
  /** The version as written. */
  readonly text: string;
  readonly version: Version;
  /** Some part of the version is missing or a wildcard. */
  readonly partial: boolean;
  /** The minor version is missing or a wildcard. */
  readonly anyMinor: boolean;
  /** Only the patch version is missing or a wildcard. */
  readonly anyPatch: boolean;
}

function isWildcard(part: string | null | undefined): boolean {
  return part === null || part === undefined || ['', 'x', 'X', '*', '.x', '.X', '.*'].includes(part);
}

function parseComparison(text: string): Comparison {
  if (text === '') {
    return {
      operator: '',
      text,
      version: new Version(0n, 0n, 0n),
      partial: true,
      anyMinor: false,
      anyPatch: false,
    };
  }
  const match = SINGLE.matcher(text);
  if (!match.find()) throw new SemverError(`improper constraint: ${text}`);
  const group = (index: number): string => match.group(index) ?? '';
  const [major, minor, patch, prerelease] = [group(3), group(4), group(5), group(6)];
  const anyMajor = isWildcard(major);
  const anyMinor = !anyMajor && isWildcard(minor);
  const anyPatch = !anyMajor && !anyMinor && isWildcard(patch);
  const partial = anyMajor || anyMinor || anyPatch;
  let full = group(2);
  if (anyMajor) full = `0.0.0${prerelease}`;
  else if (anyMinor) full = `${major}.0.0${prerelease}`;
  else if (anyPatch) full = `${major}${minor}.0${prerelease}`;
  const version = tryParseVersion(full);
  if (version === undefined) throw new SemverError('constraint parser error');
  return { operator: group(1), text: group(2), version, partial, anyMinor, anyPatch };
}

/** Rewrites `1.2 - 1.4` to `>= 1.2, <= 1.4`. */
function rewriteRanges(text: string): string {
  let out = text;
  const matcher = RANGE.matcher(text);
  while (matcher.find()) {
    const rewritten = `>= ${matcher.group(1)}, <= ${matcher.group(11)} `;
    out = out.replace(matcher.group() ?? '', () => rewritten);
  }
  return out;
}

/** Checks one comparison; returns why the version does not satisfy it, or `undefined` when it does. */
function reject(version: Version, comparison: Comparison): string | undefined {
  const { text, version: limit, partial, anyMinor, anyPatch } = comparison;
  const result = compareVersions(version, limit);
  switch (comparison.operator) {
    case '!=': {
      const equal = `${version} is equal to ${text}`;
      if (partial) {
        if (limit.major !== version.major) return undefined;
        if (anyMinor) return equal;
        if (limit.minor !== version.minor) return undefined;
        if (anyPatch)
          return comparePrerelease(version.prerelease, limit.prerelease) === 0 ? equal : undefined;
        if (limit.patch !== version.patch) return undefined;
      }
      return result === 0 ? equal : undefined;
    }
    case '>': {
      const notGreater = `${version} is less than or equal to ${text}`;
      if (partial) {
        if (version.major !== limit.major) return version.major > limit.major ? undefined : notGreater;
        if (anyMinor) return notGreater;
        if (anyPatch) return version.minor > limit.minor ? undefined : notGreater;
      }
      return result > 0 ? undefined : notGreater;
    }
    case '<':
      return result < 0 ? undefined : `${version} is greater than or equal to ${text}`;
    case '>=':
    case '=>':
      return result >= 0 ? undefined : `${version} is less than ${text}`;
    case '<=':
    case '=<': {
      const greater = `${version} is greater than ${text}`;
      if (!partial) return result <= 0 ? undefined : greater;
      if (version.major > limit.major) return greater;
      return version.major === limit.major && version.minor > limit.minor && !anyMinor ? greater : undefined;
    }
    case '~':
    case '~>':
      return rejectTilde(version, comparison, result);
    case '^':
      return rejectCaret(version, comparison, result);
    default:
      if (partial) return rejectTilde(version, comparison, result);
      return result === 0 ? undefined : `${version} is not equal to ${text}`;
  }
}

function rejectTilde(version: Version, comparison: Comparison, result: number): string | undefined {
  const { text, version: limit, anyMinor, anyPatch } = comparison;
  if (result < 0) return `${version} is less than ${text}`;
  const isZero = limit.major === 0n && limit.minor === 0n && limit.patch === 0n;
  if (isZero && !anyMinor && !anyPatch) return undefined;
  if (version.major !== limit.major) return `${version} does not have same major version as ${text}`;
  if (version.minor !== limit.minor && !anyMinor) {
    return `${version} does not have same major and minor version as ${text}`;
  }
  return undefined;
}

function rejectCaret(version: Version, comparison: Comparison, result: number): string | undefined {
  const { text, version: limit, anyMinor, anyPatch } = comparison;
  if (result < 0) return `${version} is less than ${text}`;
  if (version.major !== limit.major) return `${version} does not have same major version as ${text}`;
  if (limit.major > 0n || anyMinor) return undefined;
  if (limit.minor > 0n || anyPatch) {
    if (version.minor === limit.minor) return undefined;
    return `${version} does not have same minor version as ${text}. Expected minor versions to match when constraint major version is 0`;
  }
  if (version.minor > 0n) return `${version} does not have same minor version as ${text}`;
  if (version.patch === limit.patch) return undefined;
  return `${version} does not equal ${text}. Expect version and constraint to equal when major and minor versions are 0`;
}

/** How {@link Constraint.check} treats pre-releases. */
export interface CheckOptions {
  /** Lets pre-releases satisfy a constraint that does not mention one. */
  readonly includePrerelease?: boolean;
}

/** A parsed constraint such as `>= 1.2, < 2 || ^3.1`. */
export class Constraint {
  readonly #alternatives: readonly (readonly Comparison[])[];

  /** Use {@link parseConstraint}. */
  constructor(alternatives: readonly (readonly Comparison[])[]) {
    this.#alternatives = alternatives;
  }

  /** True when the version satisfies the constraint. */
  check(version: Version, options: CheckOptions = {}): boolean {
    return this.#alternatives.some((comparisons) => {
      if (version.prerelease !== '' && !allowsPrerelease(comparisons, options)) return false;
      return comparisons.every((comparison) => reject(version, comparison) === undefined);
    });
  }

  /** Why the version does not satisfy the constraint; empty when it does. */
  explain(version: Version, options: CheckOptions = {}): string[] {
    const reasons: string[] = [];
    let mentionedPrerelease = false;
    for (const comparisons of this.#alternatives) {
      if (version.prerelease !== '' && !allowsPrerelease(comparisons, options)) {
        if (!mentionedPrerelease) {
          reasons.push(
            `${version} is a prerelease version and the constraint is only looking for release versions`,
          );
        }
        mentionedPrerelease = true;
        continue;
      }
      const found = comparisons
        .map((comparison) => reject(version, comparison))
        .filter((r) => r !== undefined);
      if (found.length === 0) return [];
      reasons.push(...found);
    }
    return reasons;
  }

  /** The constraint in normal form. */
  toString(): string {
    return this.#alternatives
      .map((comparisons) => comparisons.map((c) => c.operator + c.text).join(' '))
      .join(' || ');
  }
}

function allowsPrerelease(comparisons: readonly Comparison[], options: CheckOptions): boolean {
  return options.includePrerelease === true || comparisons.some((c) => c.version.prerelease !== '');
}

/** Parses a constraint. Throws a {@link SemverError}. */
export function parseConstraint(text: string): Constraint {
  if (text.length > MAX_LENGTH) throw new SemverError(`improper constraint: ${text}`);
  return new Constraint(
    rewriteRanges(text)
      .split('||')
      .map((alternative) => {
        if (!VALID.matcher(alternative).find()) throw new SemverError(`improper constraint: ${alternative}`);
        const comparisons: Comparison[] = [];
        const matcher = FIND.matcher(alternative);
        while (matcher.find()) comparisons.push(parseComparison(matcher.group() ?? ''));
        return comparisons.length === 0 ? [parseComparison(alternative)] : comparisons;
      }),
  );
}
