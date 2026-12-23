/** Matching of the patterns that Argo CD accepts in its settings, projects and policies. */
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { compileGlob, type Glob } from './glob.ts';
import { compileRegex, type Regex } from './regex.ts';

export { compileGlob, type Glob } from './glob.ts';
export { matchPath } from './path-match.ts';
export { compileRegex, type Regex } from './regex.ts';

/** Keeps the most recently used compiled patterns. */
class PatternCache<T> {
  readonly #entries = new Map<string, T>();
  /** The number of patterns to keep. */
  limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get(key: string, compile: () => T): T {
    const known = this.#entries.get(key);
    const value = known ?? compile();
    if (known !== undefined) this.#entries.delete(key);
    this.#entries.set(key, value);
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.limit) break;
      this.#entries.delete(oldest);
    }
    return value;
  }
}

/** Patterns come from users, so the number of compiled ones that are kept is limited. */
const globs = new PatternCache<Glob>(10_000);
const regexes = new PatternCache<Regex>(1_000);

/** Sets how many compiled glob patterns this process keeps; 10,000 by default. */
export function setGlobCacheSize(size: number): void {
  globs.limit = size;
}

/** Matches a text with a glob pattern; throws an `INVALID_ARGUMENT` error when the pattern is malformed. */
export function matchGlobStrict(pattern: string, text: string, separators = ''): boolean {
  return globs.get(`${separators}\0${pattern}`, () => compileGlob(pattern, separators)).matches(text);
}

/**
 * Matches a text with a glob pattern. The `*` and `?` of the pattern do not match a character of `separators`. A
 * malformed pattern matches nothing.
 */
export function matchGlob(
  pattern: string,
  text: string,
  separators = '',
  logger: Logger = silentLogger,
): boolean {
  try {
    return matchGlobStrict(pattern, text, separators);
  } catch (error) {
    logger.warn(`failed to compile pattern ${pattern} due to error ${errorMessage(error)}`);
    return false;
  }
}

/** True when the regular expression matches anywhere in the text. A malformed expression matches nothing. */
export function matchRegex(pattern: string, text: string, logger: Logger = silentLogger): boolean {
  try {
    return regexes.get(pattern, () => compileRegex(pattern)).matches(text);
  } catch (error) {
    logger.warn(`failed to match pattern ${pattern} due to error ${errorMessage(error)}`);
    return false;
  }
}

/** How the entries of a list are compared with a text: `regexp` accepts `/regular expressions/` and globs. */
export type PatternKind = 'exact' | 'glob' | 'regexp';

/** True when an entry of the list matches the item. */
export function matchInList(
  list: readonly string[],
  item: string,
  kind: PatternKind,
  logger: Logger = silentLogger,
): boolean {
  return list.some((entry) => {
    if (kind === 'exact') return entry === item;
    const isRegex = kind === 'regexp' && entry.length > 2 && entry.startsWith('/') && entry.endsWith('/');
    return (isRegex && matchRegex(entry.slice(1, -1), item, logger)) || matchGlob(entry, item, '', logger);
  });
}
