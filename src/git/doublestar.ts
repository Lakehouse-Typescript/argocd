/** File name patterns with `**` and `{a,b}`, with the semantics of the Go package `doublestar`. */
import { readdirSync, type Stats, statSync } from 'node:fs';
import { join } from 'node:path';
import { ArgoError } from '../errors.ts';
import { compareStrings } from '../json/index.ts';

/** Patterns with more combinations of alternatives than this are rejected. */
const MAX_ALTERNATIVES = 1000;
/** Most files a glob may look at. */
const MAX_VISITED = 1_000_000;

const badPattern = (): ArgoError => new ArgoError('INVALID_ARGUMENT', 'syntax error in pattern');

/**
 * True when the path matches the pattern. `*` and `?` do not match `/`, `**` stands for any number of directories,
 * `{a,b}` for alternatives, `[a-z]` for one character of a class. Throws when the pattern is malformed.
 */
export function matchDoublestar(pattern: string, path: string): boolean {
  if (!isValidPattern(pattern)) throw badPattern();
  const name = Array.from(path);
  return expandAlternatives(pattern).some((single) => matchSingle(Array.from(single), name));
}

/** True when classes, alternatives and escapes of the pattern are complete. */
export function isValidPattern(pattern: string): boolean {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      if (++i >= pattern.length) return false;
    } else if (char === '[') {
      const end = classEnd(pattern, i);
      if (end < 0) return false;
      i = end;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth < 0) {
      return false;
    }
  }
  return depth === 0;
}

/** The index of the bracket that closes the class at `start`, or -1. */
function classEnd(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '^' || pattern[i] === '!') i++;
  if (pattern[i] === ']') return -1;
  for (; i < pattern.length; i++) {
    if (pattern[i] === '\\') i++;
    else if (pattern[i] === ']') return i;
  }
  return -1;
}

/** Writes a valid pattern with alternatives as several patterns without them. */
function expandAlternatives(pattern: string): string[] {
  const done: string[] = [];
  const open = [pattern];
  for (let current = open.pop(); current !== undefined; current = open.pop()) {
    const group = firstGroup(current);
    if (!group) {
      done.push(current);
      continue;
    }
    if (done.length + open.length + group.options.length > MAX_ALTERNATIVES) {
      throw new ArgoError('INVALID_ARGUMENT', 'the pattern has too many alternatives');
    }
    for (const option of group.options.reverse()) open.push(group.before + option + group.after);
  }
  return done;
}

function firstGroup(pattern: string): { before: string; options: string[]; after: string } | undefined {
  let start = 0;
  while (start < pattern.length && pattern[start] !== '{') {
    if (pattern[start] === '\\') start++;
    else if (pattern[start] === '[') start = classEnd(pattern, start);
    start++;
  }
  if (start >= pattern.length) return undefined;
  let depth = 1;
  let end = start + 1;
  for (; end < pattern.length; end++) {
    const char = pattern[end];
    if (char === '\\') end++;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) break;
  }
  return {
    before: pattern.slice(0, start),
    options: optionsOf(pattern.slice(start + 1, end)),
    after: pattern.slice(end + 1),
  };
}

/** Splits what is between two braces at its commas. */
function optionsOf(text: string): string[] {
  const options: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') i++;
    else if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (char === ',' && depth === 0) {
      options.push(text.slice(from, i));
      from = i + 1;
    }
  }
  return [...options, text.slice(from)];
}

/** Matches a pattern without alternatives. After a mismatch, the last `*` and then the last `**` take more. */
function matchSingle(pattern: readonly string[], name: readonly string[]): boolean {
  let star: { pattern: number; name: number } | undefined;
  let doublestar: { pattern: number; name: number } | undefined;
  let p = 0;
  let n = 0;
  let isSegmentStart = true;
  while (n < name.length) {
    const char = pattern[p];
    if (char === '*') {
      p++;
      if (pattern[p] === '*') {
        p++;
        if (isSegmentStart && p >= pattern.length) return true;
        if (isSegmentStart && pattern[p] === '/') {
          p++;
          doublestar = { pattern: p, name: n };
          star = undefined;
          continue;
        }
      }
      isSegmentStart = false;
      star = { pattern: p, name: n };
      continue;
    }
    const next = matchOne(pattern, p, name[n] ?? '');
    if (next !== undefined) {
      isSegmentStart = name[n] === '/' && char !== '[';
      p = next;
      n++;
      continue;
    }
    if (star && name[star.name] !== '/') {
      star.name++;
      p = star.pattern;
      n = star.name;
      isSegmentStart = false;
      continue;
    }
    if (!doublestar) return false;
    const slash = name.indexOf('/', doublestar.name);
    if (slash < 0) return false;
    doublestar.name = slash + 1;
    p = doublestar.pattern;
    n = doublestar.name;
    star = undefined;
    isSegmentStart = true;
  }
  // `a/**` and `a/**/` also match the directory itself.
  return ['', '*', '**', '/**', '**/', '/**/'].includes(pattern.slice(p).join(''));
}

/** Matches one character and returns the place in the pattern after it. */
function matchOne(pattern: readonly string[], p: number, char: string): number | undefined {
  const expected = pattern[p];
  if (expected === undefined) return undefined;
  if (expected === '?') return char === '/' ? undefined : p + 1;
  if (expected === '[') return matchClass(pattern, p + 1, char);
  if (expected === '\\') return pattern[p + 1] === char ? p + 2 : undefined;
  return expected === char ? p + 1 : undefined;
}

function matchClass(pattern: readonly string[], start: number, char: string): number | undefined {
  const code = char.codePointAt(0) ?? 0;
  const isNegated = pattern[start] === '!' || pattern[start] === '^';
  let isMember = false;
  let previous: number | undefined;
  let i = isNegated ? start + 1 : start;
  for (; i < pattern.length && pattern[i] !== ']'; i++) {
    const isRange = previous !== undefined && pattern[i] === '-' && pattern[i + 1] !== ']';
    if (isRange) i++;
    if (pattern[i] === '\\') i++;
    const current = pattern[i]?.codePointAt(0) ?? 0;
    isMember ||= isRange ? (previous ?? 0) <= code && code <= current : current === code;
    previous = isRange ? undefined : current;
  }
  return isMember === isNegated ? undefined : i + 1;
}

/**
 * Finds the files and directories below `root` that match the pattern, as paths relative to `root`. Files come in
 * the order of the original: a directory's own files before those of its subdirectories for a pattern like
 * `**\/*.yaml`, otherwise by name. Symbolic links to directories are followed, except for those that lead back to a
 * directory above them.
 */
export function globDoublestar(root: string, pattern: string): string[] {
  if (!isValidPattern(pattern)) throw badPattern();
  // The original has another algorithm for `**` before the end, which sorts all alternatives together.
  const sortsAlternatives = /^(?:[^\\]|\\.)*?\*\*(?=..)/su.test(pattern);
  return [...new Set(find({ root, visited: 0, sortsAlternatives }, pattern, true))];
}

interface Search {
  root: string;
  visited: number;
  sortsAlternatives: boolean;
}

/** Finds what a pattern matches; without `acceptsFiles` only directories. */
function find(search: Search, pattern: string, acceptsFiles: boolean): string[] {
  countVisit(search);
  if (!/^(?:[^\\]|\\.)*?[*?[{]/su.test(pattern)) {
    const path = unescapePattern(pattern);
    return isReadable(path) && statOf(search, path) ? [path] : [];
  }
  // Everything before the last segment names directories to look into.
  const split = lastSplit(pattern);
  if (pattern[split] === '}') {
    const opening = openingBrace(pattern, split);
    if (opening >= 0) return findAlternatives(search, pattern, opening, split, acceptsFiles);
  }
  const slash = pattern[split] === '/' ? split : -1;
  const directories = slash < 0 ? ['.'] : find(search, pattern.slice(0, slash), false);
  const segment = pattern.slice(slash + 1);
  return directories.flatMap((directory) => findInDirectory(search, directory, segment, acceptsFiles));
}

/** Tries the alternatives of the last braces, for each directory that the part before them matches. */
function findAlternatives(
  search: Search,
  pattern: string,
  opening: number,
  closing: number,
  acceptsFiles: boolean,
): string[] {
  const split = lastSplit(pattern.slice(0, opening));
  const slash = pattern[split] === '/' ? split : -1;
  const directories = slash < 0 ? [''] : find(search, pattern.slice(0, slash), false);
  const before = pattern.slice(slash + 1, opening);
  const after = pattern.slice(closing + 1);
  const options = optionsOf(pattern.slice(opening + 1, closing));
  // As in the original, `{a,}` finds only `a`.
  if (options.at(-1) === '') options.pop();
  const lists = directories.map((directory) => {
    const prefix = directory === '' || directory === '.' ? '' : `${directory.replace(/[*?[\]{}]/g, '\\$&')}/`;
    return options.map((option) => find(search, prefix + before + option + after, acceptsFiles));
  });
  if (search.sortsAlternatives) return [...new Set(lists.flat(2))].sort(compareStrings);
  return lists.flatMap((found) => found.reduce(merge, []));
}

/** Merges two sorted lists without duplicates. */
function merge(left: readonly string[], right: readonly string[]): string[] {
  const merged: string[] = [];
  let [i, j] = [0, 0];
  for (;;) {
    const [a, b] = [left[i], right[j]];
    if (a === undefined || b === undefined) return [...merged, ...left.slice(i), ...right.slice(j)];
    const order = compareStrings(a, b);
    merged.push(order <= 0 ? a : b);
    if (order <= 0) i++;
    if (order >= 0) j++;
  }
}

function findInDirectory(
  search: Search,
  directory: string,
  segment: string,
  acceptsFiles: boolean,
): string[] {
  if (segment === '') return statOf(search, directory)?.isDirectory() ? [directory] : [];
  if (segment === '**') return findBelow(search, directory, acceptsFiles, []);
  const expected = Array.from(segment);
  return readDirectory(search, directory)
    .filter((name) => matchSingle(expected, Array.from(name)))
    .map((name) => join(directory, name))
    .filter((path) => acceptsFiles || statOf(search, path)?.isDirectory());
}

/** The directory with everything below it; `parents` are the ids of the directories above it. */
function findBelow(
  search: Search,
  directory: string,
  acceptsFiles: boolean,
  parents: readonly string[],
): string[] {
  const stat = statOf(search, directory);
  if (!stat?.isDirectory()) return [];
  const id = `${stat.dev}:${stat.ino}`;
  if (parents.includes(id)) return [];
  const found = [directory];
  for (const name of readDirectory(search, directory)) {
    const path = join(directory, name);
    if (statOf(search, path)?.isDirectory()) {
      for (const child of findBelow(search, path, acceptsFiles, [...parents, id])) found.push(child);
    } else if (acceptsFiles) found.push(path);
  }
  return found;
}

function countVisit(search: Search): void {
  if (++search.visited > MAX_VISITED)
    throw new ArgoError('INVALID_ARGUMENT', 'the pattern matches too many files');
}

const unescapePattern = (pattern: string): string => pattern.replace(/\\([*?[\]{}])/g, '$1');

/** Paths with `..` would leave the root. */
const isReadable = (path: string): boolean =>
  path === '.' ||
  path.split('/').every((part, i, all) => (part !== '' || i === all.length - 1) && !/^\.\.?$/.test(part));

/** Information about a file, or about what a link points to; `undefined` when it does not exist. */
function statOf(search: Search, path: string): Stats | undefined {
  countVisit(search);
  try {
    return statSync(join(search.root, path), { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Names in a directory by their order in UTF-8. Directories that cannot be read are empty. */
function readDirectory(search: Search, path: string): string[] {
  countVisit(search);
  if (!isReadable(path)) return [];
  try {
    return readdirSync(join(search.root, path)).sort(compareStrings);
  } catch {
    return [];
  }
}

/** The place of the last slash or closing brace, or -1. */
function lastSplit(pattern: string): number {
  for (let i = pattern.length - 1; i >= 0; i--) {
    if ((pattern[i] === '/' || pattern[i] === '}') && pattern[i - 1] !== '\\') return i;
  }
  return -1;
}

function openingBrace(pattern: string, closing: number): number {
  let depth = 1;
  for (let i = closing - 1; i >= 0; i--) {
    if (pattern[i - 1] === '\\') continue;
    if (pattern[i] === '}') depth++;
    else if (pattern[i] === '{' && --depth === 0) return i;
  }
  return -1;
}
