/** Parser for the .NET flavour of regular expressions that Argo CD accepts between slashes in lists of patterns. */
import { ArgoError } from '../errors.ts';

/** Tells whether a character, given as code point, belongs to a set. */
export type CharTest = (code: number) => boolean;

/** A parsed regular expression. */
export type RegexNode =
  | { type: 'chars'; test: CharTest }
  | { type: 'sequence'; items: RegexNode[] }
  | { type: 'choice'; items: RegexNode[] }
  | { type: 'repeat'; item: RegexNode; min: number; max: number; lazy: boolean }
  | { type: 'capture'; item: RegexNode; group: number }
  | { type: 'reference'; group: number; ignoreCase: boolean }
  | { type: 'look'; item: RegexNode; behind: boolean; negated: boolean }
  | { type: 'atomic'; item: RegexNode }
  | { type: 'assert'; test: RegexAssertion };

/** A condition on the place between two characters. */
export type RegexAssertion =
  'textStart' | 'textEnd' | 'lastLineEnd' | 'lineStart' | 'lineEnd' | 'wordBoundary' | 'noWordBoundary';

type Options = {
  ignoreCase: boolean;
  multiline: boolean;
  explicit: boolean;
  dotAll: boolean;
  spaced: boolean;
};

const OPTION_LETTERS: Record<string, keyof Options | undefined> = {
  i: 'ignoreCase',
  m: 'multiline',
  n: 'explicit',
  s: 'dotAll',
  x: 'spaced',
};

const NO_OPTIONS: Options = {
  ignoreCase: false,
  multiline: false,
  explicit: false,
  dotAll: false,
  spaced: false,
};

/** Deeper nesting is refused, so that a pattern cannot exhaust the stack. */
const MAX_DEPTH = 200;

/** Parses a pattern; throws an `EXPRESSION_INVALID` error when it is malformed or uses an unsupported feature. */
export function parseRegex(pattern: string): RegexNode {
  // References may point to groups that come later, so the groups are collected first.
  const groups = new Groups();
  new RegexParser(pattern, groups, false).parse();
  groups.numberNames();
  return new RegexParser(pattern, groups, true).parse();
}

/** The capture groups of a pattern: unnamed ones are numbered first, then the named ones. */
class Groups {
  readonly #numbers = new Set<number>([0]);
  readonly #names = new Map<string, number>();
  unnamed = 0;

  addNumber(group: number): void {
    this.#numbers.add(group);
  }

  addName(name: string): void {
    this.#names.set(name, 0);
  }

  numberNames(): void {
    let next = this.unnamed + 1;
    for (const name of this.#names.keys()) {
      while (this.#numbers.has(next)) next++;
      this.#names.set(name, next);
      this.#numbers.add(next);
    }
    this.unnamed = 0;
  }

  find(name: string): number | undefined {
    if (!/^\d+$/.test(name)) return this.#names.get(name);
    return this.#numbers.has(Number(name)) ? Number(name) : undefined;
  }
}

class RegexParser {
  readonly #pattern: string;
  readonly #chars: string[];
  readonly #groups: Groups;
  /** False while the groups are collected: references cannot be checked yet. */
  readonly #resolve: boolean;
  #options = NO_OPTIONS;
  #at = 0;
  #depth = 0;

  constructor(pattern: string, groups: Groups, resolve: boolean) {
    this.#pattern = pattern;
    this.#chars = Array.from(pattern);
    this.#groups = groups;
    this.#resolve = resolve;
  }

  parse(): RegexNode {
    const node = this.#choice();
    if (this.#at < this.#chars.length) throw this.#error('unexpected )');
    return node;
  }

  #choice(): RegexNode {
    if (++this.#depth > MAX_DEPTH) throw this.#error('expression nests too deeply');
    const items = [this.#sequence()];
    while (this.#take('|')) items.push(this.#sequence());
    this.#depth--;
    const [first] = items;
    return items.length === 1 && first ? first : { type: 'choice', items };
  }

  #sequence(): RegexNode {
    const items: RegexNode[] = [];
    let afterQuantifier = false;
    for (;;) {
      this.#skipBlank();
      const char = this.#peek();
      if (char === undefined || char === '|' || char === ')') return { type: 'sequence', items };
      if (this.#atQuantifier()) {
        throw this.#error(
          afterQuantifier ? 'invalid nested repetition operator' : 'missing argument to repetition operator',
        );
      }
      const item = char === '\\' && this.#peek(1) === 'Q' ? this.#quoted(items) : this.#atom();
      this.#skipBlank();
      afterQuantifier = item !== undefined && this.#atQuantifier();
      if (item !== undefined) items.push(afterQuantifier ? this.#quantified(item) : item);
    }
  }

  /** Adds the characters of `\Q…\E` but returns the last one, as a quantifier after it only applies to that. */
  #quoted(items: RegexNode[]): RegexNode | undefined {
    this.#at += 2;
    for (const char of this.#quotedChars()) items.push(this.#literal(codeOf(char)));
    return items.pop();
  }

  /** Reads one item. Returns undefined for a construct that only changes the options. */
  #atom(): RegexNode | undefined {
    const char = this.#next();
    switch (char) {
      case '(':
        return this.#group();
      case '[':
        return { type: 'chars', test: this.#charSet(0) };
      case '\\':
        return this.#escape();
      case '^':
        return { type: 'assert', test: this.#options.multiline ? 'lineStart' : 'textStart' };
      case '$':
        return { type: 'assert', test: this.#options.multiline ? 'lineEnd' : 'lastLineEnd' };
      case '.':
        return { type: 'chars', test: this.#options.dotAll ? () => true : (code) => code !== 0x0a };
      default:
        return this.#literal(codeOf(char));
    }
  }

  #literal(code: number): RegexNode {
    return { type: 'chars', test: this.#folded((candidate) => candidate === code) };
  }

  /** Makes a test ignore case when that option is on. */
  #folded(test: CharTest): CharTest {
    return this.#options.ignoreCase ? (code) => test(code) || test(lower(code)) || test(upper(code)) : test;
  }

  #atQuantifier(): boolean {
    const char = this.#peek();
    return char === '*' || char === '+' || char === '?' || (char === '{' && this.#countText() !== undefined);
  }

  /** The text of a `{n}`, `{n,}` or `{n,m}` that starts here; any other `{` is an ordinary character. */
  #countText(): string | undefined {
    const end = this.#chars.indexOf('}', this.#at);
    const text = end < 0 ? '' : this.#chars.slice(this.#at, end + 1).join('');
    return /^\{\d+(,\d*)?\}$/.test(text) ? text : undefined;
  }

  #quantified(item: RegexNode): RegexNode {
    const { min, max } = this.#counts();
    this.#skipBlank();
    if (min > max) throw this.#error('invalid repeat count');
    if (this.#take('?')) return { type: 'repeat', item, min, max, lazy: true };
    const repeat: RegexNode = { type: 'repeat', item, min, max, lazy: false };
    return this.#take('+') ? { type: 'atomic', item: repeat } : repeat;
  }

  #counts(): { min: number; max: number } {
    const text = this.#countText();
    if (text === undefined) {
      const char = this.#next();
      return { min: char === '+' ? 1 : 0, max: char === '?' ? 1 : Number.POSITIVE_INFINITY };
    }
    this.#at += text.length;
    const [low = '', high] = text.slice(1, -1).split(',');
    const min = this.#number(low);
    if (high === undefined) return { min, max: min };
    return { min, max: high === '' ? Number.POSITIVE_INFINITY : this.#number(high) };
  }

  #number(digits: string): number {
    const value = Number(digits);
    if (value > 0x7fffffff) throw this.#error('capture group number out of range');
    return value;
  }

  /** Reads what follows a `(`, up to and including the `)`. */
  #group(): RegexNode | undefined {
    const outer = this.#options;
    if (this.#peek() !== '?' || this.#peek(1) === ')') {
      const group = outer.explicit ? undefined : this.#unnamedGroup();
      const item = this.#groupBody(outer);
      return group === undefined ? item : { type: 'capture', item, group };
    }
    this.#at++;
    const kind = this.#next();
    if (kind === ':') return this.#groupBody(outer);
    if (kind === '>') return { type: 'atomic', item: this.#groupBody(outer) };
    if (kind === '=' || kind === '!') return this.#look(outer, false, kind === '!');
    if (kind === '<' && (this.#peek() === '=' || this.#peek() === '!')) {
      return this.#look(outer, true, this.#next() === '!');
    }
    if (kind === '<' || kind === "'") return this.#namedGroup(outer, kind === '<' ? '>' : "'");
    this.#at--;
    this.#readOptions();
    const end = this.#next();
    if (end === ')') return undefined;
    if (end !== ':') throw this.#error('unrecognized grouping construct');
    return this.#groupBody(outer);
  }

  #groupBody(outer: Options): RegexNode {
    const item = this.#choice();
    if (!this.#take(')')) throw this.#error('missing closing )');
    this.#options = outer;
    return item;
  }

  #look(outer: Options, behind: boolean, negated: boolean): RegexNode {
    return { type: 'look', item: this.#groupBody(outer), behind, negated };
  }

  #unnamedGroup(): number {
    const group = ++this.#groups.unnamed;
    this.#groups.addNumber(group);
    return group;
  }

  #namedGroup(outer: Options, close: string): RegexNode {
    const name = this.#word();
    if (name === '' || !this.#take(close)) throw this.#error('invalid group name');
    if (/^\d/.test(name) && !/^\d+$/.test(name)) throw this.#error('invalid group name');
    if (/^0+$/.test(name)) throw this.#error('capture number cannot be zero');
    if (!this.#resolve) this.#noteGroup(name);
    const group = this.#groups.find(name) ?? 0;
    return { type: 'capture', item: this.#groupBody(outer), group };
  }

  #noteGroup(name: string): void {
    if (/^\d+$/.test(name)) this.#groups.addNumber(this.#number(name));
    else this.#groups.addName(name);
  }

  #readOptions(): void {
    let enable = true;
    const options = { ...this.#options };
    for (; ; this.#at++) {
      const char = this.#peek() ?? '';
      const option = Object.hasOwn(OPTION_LETTERS, char.toLowerCase())
        ? OPTION_LETTERS[char.toLowerCase()]
        : undefined;
      if (char === '-' || char === '+') enable = char === '+';
      else if (option !== undefined) options[option] = enable;
      else if (char.toLowerCase() !== 'u') break;
    }
    this.#options = options;
  }

  /** Reads what follows a backslash outside of a character set. */
  #escape(): RegexNode {
    const char = this.#peek();
    if (char === undefined) throw this.#error('illegal \\ at end of pattern');
    if (char === 'R') return this.#newline();
    const assertion = ESCAPED_ASSERTIONS[char];
    if (assertion !== undefined) {
      this.#at++;
      return { type: 'assert', test: assertion };
    }
    const test = this.#classEscape();
    if (test !== undefined) return { type: 'chars', test };
    return this.#reference() ?? this.#literal(this.#charEscape());
  }

  /** The characters up to `\E` or the end of the pattern. */
  #quotedChars(): string[] {
    const start = this.#at;
    let end = start;
    while (end < this.#chars.length && !(this.#chars[end] === '\\' && this.#chars[end + 1] === 'E')) end++;
    this.#at = Math.min(end + 2, this.#chars.length);
    return this.#chars.slice(start, end);
  }

  #newline(): RegexNode {
    this.#at++;
    const cr = this.#exactly(0x0d);
    const lineFeed: RegexNode = { type: 'repeat', item: this.#exactly(0x0a), min: 0, max: 1, lazy: false };
    const other: RegexNode = {
      type: 'chars',
      test: (code) => (code >= 0x0a && code <= 0x0c) || code === 0x85 || code === 0x2028 || code === 0x2029,
    };
    return {
      type: 'atomic',
      item: { type: 'choice', items: [{ type: 'sequence', items: [cr, lineFeed] }, other] },
    };
  }

  #exactly(expected: number): RegexNode {
    return { type: 'chars', test: (code) => code === expected };
  }

  /** `\1`, `\k<name>`, `\k'name'`, `\<name>` and `\'name'`. */
  #reference(): RegexNode | undefined {
    const start = this.#at;
    const named = this.#take('k');
    if (this.#take('<') || this.#take("'")) {
      const close = this.#chars[this.#at - 1] === '<' ? '>' : "'";
      const name = this.#word();
      if (name !== '' && this.#take(close)) return this.#referenceTo(name);
    }
    if (named) throw this.#error('malformed \\k<...> named back reference');
    this.#at = start;
    const digits = /^[1-9]/.test(this.#peek() ?? '') ? this.#digits() : '';
    if (digits === '') return undefined;
    if (digits.length === 1 || !this.#resolve || this.#groups.find(digits) !== undefined) {
      return this.#referenceTo(digits);
    }
    this.#at = start;
    return undefined;
  }

  #referenceTo(name: string): RegexNode {
    const group = this.#groups.find(name);
    if (group === undefined && this.#resolve) throw this.#error('reference to undefined group');
    return { type: 'reference', group: group ?? 0, ignoreCase: this.#options.ignoreCase };
  }

  #digits(): string {
    const start = this.#at;
    while (/^\d$/.test(this.#peek() ?? '')) this.#at++;
    return this.#chars.slice(start, this.#at).join('');
  }

  #word(): string {
    const start = this.#at;
    for (let char = this.#peek(); char !== undefined && isWordChar(codeOf(char)); char = this.#peek())
      this.#at++;
    return this.#chars.slice(start, this.#at).join('');
  }

  /** Reads `\d`, `\w`, `\s`, `\p{…}` and their negations when one of them follows a backslash. */
  #classEscape(): CharTest | undefined {
    const letter = this.#peek() ?? '';
    const lowered = letter.toLowerCase();
    let test: CharTest | undefined;
    if (lowered === 'd') test = (code) => DIGIT.test(String.fromCodePoint(code));
    else if (lowered === 'w') test = (code) => WORD.test(String.fromCodePoint(code));
    else if (lowered === 's') test = isSpace;
    if (test === undefined && lowered !== 'p') return undefined;
    this.#at++;
    const positive = test ?? this.#folded(this.#property());
    return letter === lowered ? positive : (code) => !positive(code);
  }

  #property(): CharTest {
    let name = this.#next();
    if (name === '{') {
      name = '';
      for (let char = this.#next(); char !== '}'; char = this.#next()) name += char;
    }
    const property = unicodeProperty(name);
    if (property === undefined) throw this.#error('unknown unicode category, script, or property');
    return (code) => property.test(String.fromCodePoint(code));
  }

  /** Reads an escape that stands for one character. */
  #charEscape(): number {
    const char = this.#next();
    if (/^[0-7]$/.test(char)) {
      this.#at--;
      return this.#octal();
    }
    if (Object.hasOwn(CONTROL_ESCAPES, char)) return CONTROL_ESCAPES[char] ?? 0;
    if (char === 'x') return this.#take('{') ? this.#bracedHex() : this.#hex(2);
    if (char === 'u') return this.#hex(4);
    if (char === 'c') return this.#control();
    if (isWordChar(codeOf(char))) throw this.#error('unrecognized escape sequence');
    return codeOf(char);
  }

  #octal(): number {
    let digits = '';
    while (digits.length < 3 && /^[0-7]$/.test(this.#peek() ?? '')) digits += this.#next();
    return Number.parseInt(digits, 8) & 0xff;
  }

  #hex(length: number): number {
    const digits = this.#chars.slice(this.#at, this.#at + length).join('');
    if (digits.length < length || !/^[0-9a-fA-F]+$/.test(digits)) {
      throw this.#error('insufficient hexadecimal digits');
    }
    this.#at += length;
    return Number.parseInt(digits, 16);
  }

  #bracedHex(): number {
    let value = 0;
    let char = this.#next();
    if (char === '}') throw this.#error('insufficient hexadecimal digits');
    for (; char !== '}'; char = this.#next()) {
      if (!/^[0-9a-fA-F]$/.test(char)) throw this.#error('missing closing }');
      value = value * 16 + Number.parseInt(char, 16);
      if (value > 0x10ffff) throw this.#error('hex values may not be larger than 0x10FFFF');
    }
    return value;
  }

  #control(): number {
    const code = codeOf(this.#next().toUpperCase()) - 0x40;
    if (code < 0 || code >= 0x20) throw this.#error('unrecognized control character');
    return code;
  }

  /** Reads a character set whose `[` was read, with its closing bracket. */
  #charSet(depth: number): CharTest {
    if (depth > MAX_DEPTH) throw this.#error('expression nests too deeply');
    const negated = this.#take('^');
    const tests: CharTest[] = [];
    let without: CharTest | undefined;
    for (let isFirst = true; isFirst || this.#peek() !== ']'; isFirst = false) {
      if (without !== undefined)
        throw this.#error('a subtraction must be the last element in a character class');
      if (!isFirst && this.#peek() === '-' && this.#peek(1) === '[') {
        this.#at += 2;
        without = this.#subtrahend(depth);
      } else {
        without = this.#setMember(tests, depth);
      }
    }
    this.#at++;
    const isMember = this.#folded((code) => tests.some((test) => test(code)));
    return (code) => isMember(code) !== negated && !(without?.(code) ?? false);
  }

  /** Reads the set after `-[`. With ignored case it only takes away the lower case letters, like the original. */
  #subtrahend(depth: number): CharTest {
    const { ignoreCase } = this.#options;
    const test = this.#charSet(depth + 1);
    return ignoreCase ? (code) => code === lower(code) && test(code) : test;
  }

  /** Reads a character, a range or a class into `tests`. Returns the set that is subtracted by `a-[…]`. */
  #setMember(tests: CharTest[], depth: number): CharTest | undefined {
    if (this.#peek() === undefined) throw this.#error('unterminated [] set');
    if (this.#peek() === '\\' && this.#peek(1) === 'Q') {
      this.#at += 2;
      for (const char of this.#quotedChars()) tests.push(this.#equals(codeOf(char)));
      return undefined;
    }
    const low = this.#setChar();
    if (typeof low === 'function') {
      tests.push(low);
      return undefined;
    }
    if (this.#peek() !== '-' || this.#peek(1) === ']' || this.#peek(1) === undefined) {
      tests.push(this.#equals(low));
      return undefined;
    }
    this.#at++;
    if (this.#take('[')) {
      tests.push(this.#equals(low));
      return this.#subtrahend(depth);
    }
    const high = this.#setChar();
    if (typeof high === 'function') throw this.#error('cannot include class in character range');
    if (low > high) throw this.#error('range in reverse order');
    tests.push((code) => low <= code && code <= high);
    return undefined;
  }

  #equals(expected: number): CharTest {
    return (code) => code === expected;
  }

  #setChar(): number | CharTest {
    const char = this.#next();
    if (char !== '\\' || this.#peek() === undefined) return codeOf(char);
    if (this.#peek() === '-') return codeOf(this.#next());
    return this.#classEscape() ?? this.#charEscape();
  }

  /** Skips comments and, with the option `x`, white space. */
  #skipBlank(): void {
    for (;;) {
      if (this.#options.spaced && /^[\t-\r ]$/.test(this.#peek() ?? '')) this.#at++;
      else if (this.#options.spaced && this.#peek() === '#') this.#skipPast('\n');
      else if (this.#peek() === '(' && this.#peek(1) === '?' && this.#peek(2) === '#') {
        if (!this.#skipPast(')')) throw this.#error('unterminated comment');
      } else return;
    }
  }

  #skipPast(char: string): boolean {
    const end = this.#chars.indexOf(char, this.#at);
    this.#at = end < 0 ? this.#chars.length : end + 1;
    return end >= 0;
  }

  #peek(offset = 0): string | undefined {
    return this.#chars[this.#at + offset];
  }

  #next(): string {
    const char = this.#chars[this.#at++];
    if (char === undefined) throw this.#error('unexpected end of pattern');
    return char;
  }

  #take(char: string): boolean {
    if (this.#peek() !== char) return false;
    this.#at++;
    return true;
  }

  #error(reason: string): ArgoError {
    return new ArgoError('EXPRESSION_INVALID', `error parsing regexp: ${reason} in \`${this.#pattern}\``);
  }
}

const ESCAPED_ASSERTIONS: Record<string, RegexAssertion | undefined> = {
  A: 'textStart',
  G: 'textStart',
  Z: 'lastLineEnd',
  z: 'textEnd',
  b: 'wordBoundary',
  B: 'noWordBoundary',
};

const CONTROL_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  e: 0x1b,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 9,
  v: 0x0b,
};

const DIGIT = /^\p{Nd}$/u;
const WORD = /^[\p{L}\p{Mn}\p{Nd}\p{Pc}]$/u;

const codeOf = (char: string): number => char.codePointAt(0) ?? 0;
const lower = (code: number): number => codeOf(String.fromCodePoint(code).toLowerCase());
const upper = (code: number): number => codeOf(String.fromCodePoint(code).toUpperCase());

/** White space as Go's `unicode.IsSpace` sees it. */
const isSpace = (code: number): boolean =>
  (code >= 9 && code <= 13) ||
  [0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000].includes(code) ||
  (code >= 0x2000 && code <= 0x200a);

/** True for the characters that `\b` treats as part of a word. */
export const isWordChar = (code: number): boolean =>
  WORD.test(String.fromCodePoint(code)) || code === 0x200c || code === 0x200d;

/** The expression that tests one character for a Unicode category or script. */
function unicodeProperty(name: string): RegExp | undefined {
  if (!/^\w+$/.test(name)) return undefined;
  for (const property of [name, `Script=${name}`]) {
    try {
      return new RegExp(`^\\p{${property}}$`, 'u');
    } catch {
      // Not a category; it may be a script.
    }
  }
  return undefined;
}
