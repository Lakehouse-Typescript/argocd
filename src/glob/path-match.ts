/** Shell file name patterns with the semantics of Go's `filepath.Match`. */
import { ArgoError } from '../errors.ts';

const badPattern = (): ArgoError => new ArgoError('INVALID_ARGUMENT', 'syntax error in pattern');

/**
 * True when `name` matches `pattern`: `*` and `?` do not match `/`, `[a-z]` and `[^a-z]` are character classes and
 * `\` takes the next character literally. Throws when the matching reads a malformed part of the pattern.
 */
export function matchPath(pattern: string, name: string): boolean {
  const chunks = splitChunks(Array.from(pattern));
  let rest = Array.from(name);
  for (const [index, chunk] of chunks.entries()) {
    const isLast = index === chunks.length - 1;
    if (chunk.star && chunk.chars.length === 0) return !rest.includes('/');
    const remaining = matchFrom(chunk, rest, isLast);
    if (remaining === undefined) return false;
    rest = remaining;
  }
  return rest.length === 0;
}

/** A part of the pattern without stars, which may have stars before it. */
type Chunk = { star: boolean; chars: string[] };

function splitChunks(pattern: string[]): Chunk[] {
  const chunks: Chunk[] = [];
  let at = 0;
  while (at < pattern.length) {
    const start = at;
    while (pattern[at] === '*') at++;
    const star = at > start;
    const from = at;
    let inClass = false;
    for (; at < pattern.length; at++) {
      const char = pattern[at];
      if (char === '\\' && at + 1 < pattern.length) at++;
      else if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '*' && !inClass) break;
    }
    chunks.push({ star, chars: pattern.slice(from, at) });
  }
  return chunks;
}

/** Matches the chunk at the first place where it fits and returns what is left of the name. */
function matchFrom(chunk: Chunk, name: string[], isLast: boolean): string[] | undefined {
  for (let skipped = 0; ; skipped++) {
    const end = matchChunk(chunk.chars, name, skipped);
    if (end !== undefined && (end === name.length || !isLast)) return name.slice(end);
    if (!chunk.star || skipped >= name.length || name[skipped] === '/') return undefined;
  }
}

/** Returns where the chunk ends in the name. Reads the whole chunk even after a mismatch, to report bad patterns. */
function matchChunk(chunk: string[], name: string[], start: number): number | undefined {
  let at = start;
  let failed = false;
  let index = 0;
  while (index < chunk.length) {
    failed ||= at >= name.length;
    const char = chunk[index];
    if (char === '[') {
      const parsed = matchClass(chunk, index + 1, name[at] ?? '\0');
      failed ||= !parsed.matched;
      index = parsed.next;
    } else if (char === '?') {
      failed ||= name[at] === '/';
      index++;
    } else {
      if (char === '\\') index++;
      if (index >= chunk.length) throw badPattern();
      failed ||= chunk[index] !== name[at];
      index++;
    }
    at++;
  }
  return failed ? undefined : at;
}

function matchClass(chunk: string[], start: number, char: string): { matched: boolean; next: number } {
  const negated = chunk[start] === '^';
  let index = negated ? start + 1 : start;
  let isMember = false;
  for (let ranges = 0; ranges === 0 || chunk[index] !== ']'; ranges++) {
    const low = classChar(chunk, index);
    let high = low;
    if (chunk[low.next] === '-') high = classChar(chunk, low.next + 1);
    isMember ||= low.code <= codeOf(char) && codeOf(char) <= high.code;
    index = high.next;
  }
  return { matched: isMember !== negated, next: index + 1 };
}

/** Reads one possibly escaped character of a class, after which the class must go on. */
function classChar(chunk: string[], start: number): { code: number; next: number } {
  let index = start;
  if (chunk[index] === '-' || chunk[index] === ']') throw badPattern();
  if (chunk[index] === '\\') index++;
  const char = chunk[index];
  if (char === undefined || index + 1 >= chunk.length) throw badPattern();
  return { code: codeOf(char), next: index + 1 };
}

const codeOf = (char: string): number => char.codePointAt(0) ?? 0;
