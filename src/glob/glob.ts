/**
 * Glob patterns with the syntax and the errors of the Go library `gobwas/glob`.
 *
 * `*` matches any text without a separator, `**` any text, `?` one character that is not a separator, `[a-z]`,
 * `[abc]` and `[!…]` a character class, `{a,b}` one of several patterns and `\` takes the next character
 * literally. Matching follows all alternatives at once, so its cost is bounded by the length of the pattern times
 * the length of the text, whatever the pattern is.
 */
import { ArgoError } from '../errors.ts';

/** A compiled glob pattern. */
export interface Glob {
  /** True when the whole text matches. */
  matches(text: string): boolean;
}

type CharClass = { negated: boolean; low: number; high: number } | { negated: boolean; set: Set<number> };

/** One step of the compiled pattern. Steps run in order unless they say otherwise. */
type Step =
  | { op: 'char'; code: number }
  | { op: 'one' }
  | { op: 'class'; class: CharClass }
  /** Any number of characters; `crossing` ones may be separators. */
  | { op: 'star'; crossing: boolean }
  /** Goes on at each of the targets. */
  | { op: 'fork'; targets: number[] }
  | { op: 'jump'; target: number };

/** Compiles a pattern; throws an `INVALID_ARGUMENT` error when it is malformed. */
export function compileGlob(pattern: string, separators = ''): Glob {
  const steps = new GlobParser(pattern, separators === '').parse();
  return literalGlob(steps) ?? starGlob(steps) ?? new StepGlob(steps, separators);
}

class GlobParser {
  readonly #chars: string[];
  readonly #starsCross: boolean;
  readonly #steps: Step[] = [];
  /** The open `{` groups: where each forks and the jumps that leave its alternatives. */
  readonly #groups: { fork: number[]; exits: { op: 'jump'; target: number }[] }[] = [];
  #at = 0;

  constructor(pattern: string, starsCross: boolean) {
    this.#chars = Array.from(pattern);
    this.#starsCross = starsCross;
  }

  parse(): Step[] {
    while (this.#at < this.#chars.length) this.#term();
    if (this.#groups.length > 0) throw this.#error('unclosed `{`');
    return this.#steps;
  }

  #term(): void {
    const char = this.#chars[this.#at++] ?? '';
    const group = this.#groups.at(-1);
    if (char === '*') this.#star();
    else if (char === '?') this.#steps.push({ op: 'one' });
    else if (char === '[') this.#steps.push({ op: 'class', class: this.#class() });
    else if (char === '{') this.#open();
    else if (char === ',' && group) this.#nextAlternative(group);
    else if (char === '}' && group) this.#close(group);
    else this.#char(char === '\\' ? this.#escaped() : char);
  }

  #star(): void {
    const isSuper = this.#chars[this.#at] === '*';
    if (isSuper) this.#at++;
    this.#steps.push({ op: 'star', crossing: isSuper || this.#starsCross });
  }

  #char(char: string): void {
    this.#steps.push({ op: 'char', code: codeOf(char) });
  }

  #escaped(): string {
    const char = this.#chars[this.#at++];
    if (char !== undefined) return char;
    this.#at = this.#chars.length;
    throw this.#error('trailing backslash');
  }

  #open(): void {
    const fork = [this.#steps.length + 1];
    this.#steps.push({ op: 'fork', targets: fork });
    this.#groups.push({ fork, exits: [] });
  }

  #nextAlternative(group: { fork: number[]; exits: { op: 'jump'; target: number }[] }): void {
    const exit = { op: 'jump' as const, target: 0 };
    this.#steps.push(exit);
    group.exits.push(exit);
    group.fork.push(this.#steps.length);
  }

  #close(group: { exits: { op: 'jump'; target: number }[] }): void {
    this.#groups.pop();
    for (const exit of group.exits) exit.target = this.#steps.length;
  }

  /** Reads a character class whose `[` was read. A class is either one range or a list of characters. */
  #class(): CharClass {
    const negated = this.#chars[this.#at] === '!';
    if (negated) this.#at++;
    const low = this.#chars[this.#at];
    if (low !== undefined && this.#chars[this.#at + 1] === '-') return this.#range(negated, low);
    const set = new Set<number>();
    for (;;) {
      const char = this.#classChar();
      if (char === ']') break;
      set.add(codeOf(char === '\\' ? this.#classChar() : char));
    }
    if (set.size === 0) throw this.#error('could not parse range');
    return { negated, set };
  }

  #range(negated: boolean, low: string): CharClass {
    this.#at += 2;
    const high = this.#classChar();
    if (this.#classChar() !== ']') throw this.#error('expected close range character');
    if (codeOf(high) < codeOf(low)) throw this.#error('range hi character is less than lo');
    return { negated, low: codeOf(low), high: codeOf(high) };
  }

  #classChar(): string {
    const char = this.#chars[this.#at];
    if (char === undefined) throw this.#error('unexpected end of input');
    this.#at++;
    return char;
  }

  #error(reason: string): ArgoError {
    const offset = Buffer.byteLength(this.#chars.slice(0, this.#at).join(''));
    return new ArgoError('INVALID_ARGUMENT', `glob: syntax error at ${offset}: ${reason}`);
  }
}

const codeOf = (char: string): number => char.codePointAt(0) ?? 0;

/** The fast form of a pattern without wildcards. */
function literalGlob(steps: Step[]): Glob | undefined {
  const text = literalText(steps);
  return text === undefined ? undefined : { matches: (candidate) => candidate === text };
}

function literalText(steps: Step[]): string | undefined {
  let text = '';
  for (const step of steps) {
    if (step.op !== 'char') return undefined;
    text += String.fromCodePoint(step.code);
  }
  return text;
}

/** The fast form of a pattern that only has stars which match everything: the parts must follow each other. */
function starGlob(steps: Step[]): Glob | undefined {
  const parts: string[] = [''];
  for (const step of steps) {
    if (step.op === 'char') parts.push((parts.pop() ?? '') + String.fromCodePoint(step.code));
    else if (step.op === 'star' && step.crossing) parts.push('');
    else return undefined;
  }
  const first = parts.shift() ?? '';
  const last = parts.pop() ?? '';
  const middle = parts.filter((part) => part !== '');
  return {
    matches(text) {
      const end = text.length - last.length;
      if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
      let at = first.length;
      for (const part of middle) {
        const found = text.indexOf(part, at);
        if (found < 0) return false;
        at = found + part.length;
      }
      return at <= end;
    },
  };
}

/** Matches by keeping the set of steps that the text read so far can lead to. */
class StepGlob implements Glob {
  readonly #steps: Step[];
  readonly #separators: Set<number>;
  readonly #buffers: [ActiveSteps, ActiveSteps];

  constructor(steps: Step[], separators: string) {
    this.#steps = steps;
    this.#separators = new Set(Array.from(separators, codeOf));
    this.#buffers = [new ActiveSteps(steps), new ActiveSteps(steps)];
  }

  matches(text: string): boolean {
    let [active, next] = this.#buffers;
    active.clear();
    active.add(0);
    for (const char of text) {
      const code = codeOf(char);
      next.clear();
      for (const at of active.list) {
        const step = this.#steps[at];
        if (step === undefined || !this.#accepts(step, code)) continue;
        next.add(step.op === 'star' ? at : at + 1);
      }
      if (next.list.length === 0) return false;
      [active, next] = [next, active];
    }
    return active.has(this.#steps.length);
  }

  #accepts(step: Step, code: number): boolean {
    switch (step.op) {
      case 'char':
        return step.code === code;
      case 'one':
        return !this.#separators.has(code);
      case 'star':
        return step.crossing || !this.#separators.has(code);
      case 'class':
        return classHas(step.class, code) !== step.class.negated;
      default:
        return false;
    }
  }
}

const classHas = (charClass: CharClass, code: number): boolean =>
  'set' in charClass ? charClass.set.has(code) : charClass.low <= code && code <= charClass.high;

/** A set of steps that also holds every step which can be reached without reading a character. */
class ActiveSteps {
  readonly list: number[] = [];
  readonly #steps: Step[];
  readonly #marks: Uint8Array;

  constructor(steps: Step[]) {
    this.#steps = steps;
    this.#marks = new Uint8Array(steps.length + 1);
  }

  has(at: number): boolean {
    return this.#marks[at] === 1;
  }

  clear(): void {
    for (const at of this.list) this.#marks[at] = 0;
    this.list.length = 0;
  }

  add(first: number): void {
    const pending = [first];
    for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
      if (this.#marks[at] === 1) continue;
      this.#marks[at] = 1;
      this.list.push(at);
      const step = this.#steps[at];
      if (step?.op === 'fork') for (const target of step.targets) pending.push(target);
      else if (step?.op === 'jump') pending.push(step.target);
      else if (step?.op === 'star') pending.push(at + 1);
    }
  }
}
