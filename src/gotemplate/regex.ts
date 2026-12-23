/** Go's `regexp` package on top of `re2js`, which implements the same syntax in linear time. */

import { performance } from 'node:perf_hooks';
import { RE2JS, RE2JSException, RE2JSSyntaxException } from 're2js';
import type { Budget } from './context.ts';
import { canBackquote, quote } from './strconv.ts';
import { GoError } from './values.ts';

/** Longer patterns are refused; compiling one takes time in proportion to its size after repetition. */
const MAX_PATTERN = 10_000;

/** With the flag `u` this only matches surrogates without a partner. */
const INVALID_BYTES = /[\uD800-\uDFFF]/gu;

/** One match: the start and end of the whole match and of every group, -1 for a group that did not take part. */
type Match = readonly number[];

/** A compiled expression. */
export class Regex {
  readonly #compiled: RE2JS;
  readonly #budget: Budget;
  readonly #isEmpty: boolean;
  /** The groups of each name. */
  readonly #names: ReadonlyMap<string, readonly number[]>;

  /** Compiles a pattern. Throws a {@link GoError} with Go's message. */
  constructor(pattern: string, budget: Budget) {
    this.#budget = budget;
    this.#isEmpty = pattern === '';
    budget.spend(10 + pattern.length);
    if (pattern.length > MAX_PATTERN)
      throw new GoError(`error parsing regexp: expression too large: \`${pattern}\``);
    const invalid = pattern.search(/(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]/);
    if (invalid >= 0) throw new GoError(`error parsing regexp: invalid UTF-8: \`${pattern.slice(invalid)}\``);
    const names = new Map<string, number[]>();
    try {
      // Names are looked up here and not by the library, which refuses a name used twice.
      this.#compiled = RE2JS.compile(numberGroups(pattern, names));
    } catch (error) {
      if (!(error instanceof RE2JSException)) throw error;
      throw new GoError(explain(pattern, error));
    }
    // Repetition makes the program much longer than the pattern.
    budget.spend(this.#compiled.programSize());
    this.#names = names;
  }

  /** `regexp.MustCompile`, whose message names the pattern again. */
  static must(pattern: string, budget: Budget): Regex {
    try {
      return new Regex(pattern, budget);
    } catch (error) {
      if (!(error instanceof GoError)) throw error;
      const shown = canBackquote(pattern) ? `\`${pattern}\`` : quote(pattern);
      throw new GoError(`regexp: Compile(${shown}): ${error.message}`);
    }
  }

  /** Charges for running over `text` once: at worst every instruction looks at every character. */
  #charge(text: string): void {
    this.#budget.spend(1 + (text.length * this.#compiled.programSize()) / 1000);
  }

  /** A matcher for `text`, in which an invalid byte counts as U+FFFD. Both are one unit long. */
  #matcher(text: string): ReturnType<RE2JS['matcher']> {
    this.#charge(text);
    return this.#compiled.matcher(text.replace(INVALID_BYTES, '\uFFFD'));
  }

  test(text: string): boolean {
    return this.#matcher(text).find();
  }

  /** The first match, or an empty string. */
  find(text: string): string {
    const matcher = this.#matcher(text);
    return matcher.find() ? text.slice(matcher.start(), matcher.end()) : '';
  }

  /**
   * Calls `visit` for the match at or after a position until it returns `undefined`.
   *
   * Every search may read the rest of the text, for example with `x(.*y)?`, and does not tell how much it read.
   * So searches are charged for the time they take, at one step per microsecond.
   */
  #scan(text: string, visit: (match: Match, from: number) => number | undefined): void {
    const matcher = this.#matcher(text);
    const groups = matcher.groupCount();
    const start = performance.now();
    let charged = 0;
    for (let from: number | undefined = 0; from !== undefined && from <= text.length; ) {
      const due = Math.max((performance.now() - start) * 1000 - charged, 1);
      this.#budget.spend(due);
      charged += due;
      if (!matcher.find(from)) return;
      const match: number[] = [];
      for (let i = 0; i <= groups; i++) match.push(matcher.start(i), matcher.end(i));
      from = visit(match, from);
    }
  }

  /** The matches as positions, at most `limit` of them unless it is negative. */
  #findAll(text: string, limit: number): Match[] {
    const found: Match[] = [];
    let previousEnd = -1;
    if (limit === 0) return found;
    this.#scan(text, (match, from) => {
      const [start, end] = match as [number, number];
      // An empty match right after another match does not count.
      if (end !== from || start !== previousEnd) found.push(match);
      previousEnd = end;
      if (found.length === limit) return undefined;
      return end === from ? from + widthAt(text, from) : end;
    });
    return found;
  }

  /** `FindAllString`; `undefined` when nothing matches. */
  findAll(text: string, limit: number): string[] | undefined {
    const found = this.#findAll(text, limit);
    return found.length === 0 ? undefined : found.map(([start, end]) => text.slice(start, end));
  }

  /** `ReplaceAllString`, or `ReplaceAllLiteralString` when `expand` is false. */
  replaceAll(text: string, replacement: string, expand: boolean): string {
    const parts: string[] = [];
    let length = 0;
    let lastEnd = 0;
    const push = (part: string): void => {
      length += part.length;
      if (length > this.#budget.limits.maxOutputLength) this.#budget.text(length);
      parts.push(part);
    };
    const isTemplate = expand && replacement.includes('$');
    this.#scan(text, (match, from) => {
      const [start, end] = match as [number, number];
      push(text.slice(lastEnd, start));
      if (end > lastEnd || start === 0) {
        push(isTemplate ? expandTemplate(replacement, text, match, this.#names) : replacement);
      }
      lastEnd = end;
      return Math.max(from + widthAt(text, from), end);
    });
    push(text.slice(lastEnd));
    this.#budget.text(length);
    return parts.join('');
  }

  /** `Split`; `undefined` for a limit of 0. */
  split(text: string, limit: number): string[] | undefined {
    if (limit === 0) return undefined;
    if (!this.#isEmpty && text === '') return [''];
    const parts: string[] = [];
    let begin = 0;
    let end = 0;
    for (const match of this.#findAll(text, limit)) {
      if (limit > 0 && parts.length === limit - 1) break;
      end = match[0]!;
      if (match[1] !== 0) parts.push(text.slice(begin, end));
      begin = match[1]!;
    }
    if (end !== text.length) parts.push(text.slice(begin));
    return parts;
  }
}

/**
 * Collects the names of the groups. Returns the pattern with each name that was used before removed, because Go
 * allows several groups with the same name.
 */
function numberGroups(pattern: string, names: Map<string, number[]>): string {
  if (!pattern.includes('<')) return pattern;
  let out = '';
  let last = 0;
  let group = 0;
  // Quoted text, escapes and character classes, which may contain parentheses, or the start of a group.
  const token =
    /\\Q[\s\S]*?(?:\\E|$)|\\[\s\S]|\[\^?\]?(?:\[:\^?\w*:\]|\\[\s\S]|[^\\\]])*(?:\]|\\?$)|\((?:\?P?<(\w+)>|(?!\?))/g;
  for (const match of pattern.matchAll(token)) {
    if (match[0][0] !== '(') continue;
    group++;
    const name = match[1];
    if (name === undefined) continue;
    const groups = names.get(name);
    if (groups === undefined) {
      names.set(name, [group]);
    } else {
      groups.push(group);
      out += `${pattern.slice(last, match.index)}(`;
      last = match.index + match[0].length;
    }
  }
  return out + pattern.slice(last);
}

/** Go's message for a pattern the library refuses. */
function explain(pattern: string, error: RE2JSException): string {
  if (!(error instanceof RE2JSSyntaxException)) return `error parsing regexp: ${error.message}`;
  const part = error.input ?? (error.error.startsWith('trailing backslash') ? '' : pattern);
  return `error parsing regexp: ${error.error}: \`${part}\``;
}

/** The length of the character at a position; 1 at the end of the text. */
function widthAt(text: string, at: number): number {
  return (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
}

/** Replaces `$1`, `${1}`, `$name`, `${name}` and `$$`. */
function expandTemplate(
  template: string,
  text: string,
  match: Match,
  names: ReadonlyMap<string, readonly number[]>,
): string {
  const group = (name: string): string => {
    const isNumber = /^(?:0|[1-9][0-9]{0,8})$/.test(name);
    const indexes = isNumber ? [Number(name)] : (names.get(name) ?? []);
    const index = indexes.find((i) => (match[2 * i] ?? -1) >= 0);
    return index === undefined ? '' : text.slice(match[2 * index], match[2 * index + 1]);
  };
  return template.replace(
    /\$(?:(\$)|\{([\p{L}\p{Nd}_]+)\}|([\p{L}\p{Nd}_]+))/gu,
    (_, dollar: string | undefined, braced: string | undefined, plain: string | undefined) =>
      dollar ?? group((braced ?? plain)!),
  );
}

/** `regexp.QuoteMeta`. */
export function quoteMeta(text: string): string {
  return text.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
}
