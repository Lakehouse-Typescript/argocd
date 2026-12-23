/**
 * Regular expressions with look-around and back references, as Argo CD accepts them in lists of namespaces.
 *
 * RE2 does not have these features and the backtracking of `RegExp` has no limit, hence this small engine. It never
 * visits the same step at the same place twice, so the cost is bounded by the length of the pattern times the
 * length of the text. Only back references need plain backtracking; there a budget of steps applies, and a
 * match that exceeds it fails.
 */
import { ArgoError } from '../errors.ts';
import {
  type CharTest,
  isWordChar,
  parseRegex,
  type RegexAssertion,
  type RegexNode,
} from './regex-parser.ts';

/** A compiled regular expression. */
export interface Regex {
  /** True when the expression matches anywhere in the text. Throws when the match takes too much work. */
  matches(text: string): boolean;
}

/** Compiles a pattern; throws an `EXPRESSION_INVALID` error when it is malformed or too large. */
export function compileRegex(pattern: string): Regex {
  const tree = parseRegex(pattern);
  const program = new Compiler(hasReference(tree)).compile(tree);
  return { matches: (text) => new Matching(program, text).search() };
}

const MAX_STEPS = 20_000;
const MAX_WORK = 2_000_000;

type Step =
  | { op: 'chars'; test: CharTest; back: boolean }
  | { op: 'split'; first: number; second: number }
  | { op: 'jump'; to: number }
  | { op: 'assert'; test: RegexAssertion }
  /** Remembers where a round of a loop starts. */
  | { op: 'mark'; slot: number }
  /** Leaves a loop whose last round was empty. */
  | { op: 'leaveIfEmpty'; slot: number; to: number }
  /** The first (`open`) and the second end of a group that the path reaches; `slot` tells groups of one name apart. */
  | { op: 'open' | 'close'; group: number; slot: number }
  | { op: 'reference'; group: number; ignoreCase: boolean; back: boolean }
  /** Runs the steps after this one up to `end` on their own. */
  | { op: 'sub'; kind: 'look' | 'notLook' | 'atomic'; end: number }
  | { op: 'accept' };

type Program = { steps: Step[]; usesGroups: boolean };

function hasReference(node: RegexNode): boolean {
  if (node.type === 'reference') return true;
  if ('items' in node) return node.items.some(hasReference);
  return 'item' in node && hasReference(node.item);
}

class Compiler {
  readonly #steps: Step[] = [];
  readonly #usesGroups: boolean;
  #slots = 0;

  constructor(usesGroups: boolean) {
    this.#usesGroups = usesGroups;
  }

  compile(tree: RegexNode): Program {
    this.#node(tree, false);
    this.#emit({ op: 'accept' });
    return { steps: this.#steps, usesGroups: this.#usesGroups };
  }

  #emit<T extends Step>(step: T): T {
    if (this.#steps.length >= MAX_STEPS) {
      throw new ArgoError('EXPRESSION_INVALID', 'error parsing regexp: expression is too large');
    }
    this.#steps.push(step);
    return step;
  }

  /** `back` is true inside of a look-behind, where the text is read from right to left. */
  #node(node: RegexNode, back: boolean): void {
    switch (node.type) {
      case 'chars':
        this.#emit({ op: 'chars', test: node.test, back });
        break;
      case 'sequence':
        for (const item of back ? node.items.toReversed() : node.items) this.#node(item, back);
        break;
      case 'choice':
        this.#choice(node.items, back);
        break;
      case 'repeat':
        this.#repeat(node, back);
        break;
      case 'capture': {
        const slot = this.#slots++;
        this.#emit({ op: 'open', group: node.group, slot });
        this.#node(node.item, back);
        this.#emit({ op: 'close', group: node.group, slot });
        break;
      }
      case 'reference':
        this.#emit({ op: 'reference', group: node.group, ignoreCase: node.ignoreCase, back });
        break;
      case 'look':
        this.#sub(node.negated ? 'notLook' : 'look', node.item, node.behind);
        break;
      case 'atomic':
        this.#sub('atomic', node.item, back);
        break;
      case 'assert':
        this.#emit({ op: 'assert', test: node.test });
        break;
    }
  }

  #sub(kind: 'look' | 'notLook' | 'atomic', item: RegexNode, back: boolean): void {
    const step = this.#emit({ op: 'sub' as const, kind, end: 0 });
    this.#node(item, back);
    this.#emit({ op: 'accept' });
    step.end = this.#steps.length;
  }

  #choice(items: RegexNode[], back: boolean): void {
    const exits: { to: number }[] = [];
    for (const [index, item] of items.entries()) {
      if (index === items.length - 1) {
        this.#node(item, back);
        break;
      }
      const split = this.#emit({ op: 'split' as const, first: this.#steps.length + 1, second: 0 });
      this.#node(item, back);
      exits.push(this.#emit({ op: 'jump' as const, to: 0 }));
      split.second = this.#steps.length;
    }
    for (const exit of exits) exit.to = this.#steps.length;
  }

  #repeat(node: RegexNode & { type: 'repeat' }, back: boolean): void {
    if (isNothing(node.item)) return;
    for (let count = 0; count < node.min; count++) this.#node(node.item, back);
    if (node.max === Number.POSITIVE_INFINITY) this.#loop(node, back);
    else this.#optional(node, node.max - node.min, back);
  }

  #loop(node: RegexNode & { type: 'repeat' }, back: boolean): void {
    const start = this.#steps.length;
    const split = this.#emit({ op: 'split' as const, first: 0, second: 0 });
    if (canBeEmpty(node.item)) {
      const slot = this.#slots++;
      this.#emit({ op: 'mark', slot });
      this.#node(node.item, back);
      this.#emit({ op: 'leaveIfEmpty', slot, to: this.#steps.length + 2 });
    } else this.#node(node.item, back);
    this.#emit({ op: 'jump', to: start });
    this.#aim(split, start + 1, node.lazy);
  }

  #optional(node: RegexNode & { type: 'repeat' }, count: number, back: boolean): void {
    const splits: { at: number; split: { first: number; second: number } }[] = [];
    for (let index = 0; index < count; index++) {
      const at = this.#steps.length;
      splits.push({ at, split: this.#emit({ op: 'split' as const, first: 0, second: 0 }) });
      this.#node(node.item, back);
    }
    for (const { at, split } of splits) this.#aim(split, at + 1, node.lazy);
  }

  /** Points a split at the repeated item and at the end of the steps; a lazy one tries the end first. */
  #aim(split: { first: number; second: number }, item: number, lazy: boolean): void {
    split.first = lazy ? this.#steps.length : item;
    split.second = lazy ? item : this.#steps.length;
  }
}

/** True for an expression that only matches the empty text, so that repeating it changes nothing. */
function isNothing(node: RegexNode): boolean {
  return (node.type === 'sequence' || node.type === 'choice') && node.items.every(isNothing);
}

/** False when every match of the expression has at least one character. */
function canBeEmpty(node: RegexNode): boolean {
  switch (node.type) {
    case 'chars':
      return false;
    case 'sequence':
      return node.items.every(canBeEmpty);
    case 'choice':
      return node.items.some(canBeEmpty);
    case 'repeat':
      return node.min === 0 || canBeEmpty(node.item);
    case 'capture':
    case 'atomic':
      return canBeEmpty(node.item);
    default:
      return true;
  }
}

type Range = { start: number; end: number };
/** What a path through the program remembers besides its place. Never changed in place. */
type Memory = { groups: ReadonlyMap<number, Range>; marks: ReadonlyMap<number, number> };
type Thread = { at: number; place: number; memory: Memory };

const NO_MEMORY: Memory = { groups: new Map(), marks: new Map() };

/** One search in one text. */
class Matching {
  readonly #steps: Step[];
  readonly #usesGroups: boolean;
  readonly #text: number[];
  #work = MAX_WORK;

  constructor(program: Program, text: string) {
    this.#steps = program.steps;
    this.#usesGroups = program.usesGroups;
    this.#text = Array.from(text, (char) => char.codePointAt(0) ?? 0);
  }

  search(): boolean {
    const visited = new Set<number>();
    for (let start = 0; start <= this.#text.length; start++) {
      if (this.#run({ at: 0, place: start, memory: NO_MEMORY }, visited)) return true;
    }
    return false;
  }

  /** Follows the program from a step to the next `accept` and returns the state there, or undefined. */
  #run(start: Thread, visited: Set<number>): Thread | undefined {
    const pending = [start];
    for (let thread = pending.pop(); thread !== undefined; thread = pending.pop()) {
      for (let next: Thread | undefined = thread; next !== undefined; ) {
        if (this.#steps[next.at]?.op === 'accept') return next;
        if (!this.#usesGroups) {
          // Without references the rest of a path only depends on the step and the place: the marks of loops only
          // skip a round that starts where another one started already.
          const key: number = next.at * (this.#text.length + 1) + next.place;
          if (visited.has(key)) break;
          visited.add(key);
        }
        next = this.#advance(next, pending);
      }
    }
    return undefined;
  }

  #advance(thread: Thread, pending: Thread[]): Thread | undefined {
    if (--this.#work < 0) throw new ArgoError('EXPRESSION_INVALID', 'regular expression takes too much work');
    const step = this.#steps[thread.at];
    const { place, memory } = thread;
    const at = thread.at + 1;
    switch (step?.op) {
      case 'chars': {
        const code = this.#text[step.back ? place - 1 : place];
        if (code === undefined || !step.test(code)) return undefined;
        return { at, place: step.back ? place - 1 : place + 1, memory };
      }
      case 'split':
        pending.push({ at: step.second, place, memory });
        return { at: step.first, place, memory };
      case 'jump':
        return { at: step.to, place, memory };
      case 'assert':
        return this.#holds(step.test, place) ? { at, place, memory } : undefined;
      case 'mark':
        return { at, place, memory: withMark(memory, step.slot, place) };
      case 'leaveIfEmpty':
        return { at: memory.marks.get(step.slot) === place ? step.to : at, place, memory };
      case 'open':
      case 'close':
        return { at, place, memory: this.#withGroup(memory, step, place) };
      case 'reference':
        return this.#reference(step, thread);
      case 'sub':
        return this.#sub(step, thread);
      default:
        return undefined;
    }
  }

  #withGroup(memory: Memory, step: Step & { op: 'open' | 'close' }, place: number): Memory {
    if (!this.#usesGroups) return memory;
    // The group only counts as matched once it is closed; until then references see its former match.
    if (step.op === 'open') return withMark(memory, step.slot, place);
    const opened = memory.marks.get(step.slot) ?? place;
    const range = { start: Math.min(opened, place), end: Math.max(opened, place) };
    return { groups: new Map(memory.groups).set(step.group, range), marks: memory.marks };
  }

  #reference(step: Step & { op: 'reference' }, thread: Thread): Thread | undefined {
    const range = thread.memory.groups.get(step.group);
    if (range === undefined) return undefined;
    const length = range.end - range.start;
    const from = step.back ? thread.place - length : thread.place;
    if (from < 0 || from + length > this.#text.length) return undefined;
    for (let index = 0; index < length; index++) {
      if (!sameChar(this.#text[range.start + index], this.#text[from + index], step.ignoreCase))
        return undefined;
    }
    return { at: thread.at + 1, place: step.back ? from : from + length, memory: thread.memory };
  }

  #sub(step: Step & { op: 'sub' }, thread: Thread): Thread | undefined {
    const result = this.#run({ ...thread, at: thread.at + 1 }, new Set());
    if (step.kind === 'notLook') return result ? undefined : { ...thread, at: step.end };
    if (result === undefined) return undefined;
    const place = step.kind === 'atomic' ? result.place : thread.place;
    return { at: step.end, place, memory: result.memory };
  }

  #holds(test: RegexAssertion, place: number): boolean {
    const text = this.#text;
    switch (test) {
      case 'textStart':
        return place === 0;
      case 'textEnd':
        return place === text.length;
      case 'lastLineEnd':
        return place === text.length || (place === text.length - 1 && text[place] === 0x0a);
      case 'lineStart':
        return place === 0 || text[place - 1] === 0x0a;
      case 'lineEnd':
        return place === text.length || text[place] === 0x0a;
      case 'wordBoundary':
        return this.#isWordAt(place - 1) !== this.#isWordAt(place);
      case 'noWordBoundary':
        return this.#isWordAt(place - 1) === this.#isWordAt(place);
    }
  }

  #isWordAt(place: number): boolean {
    const code = this.#text[place];
    return code !== undefined && isWordChar(code);
  }
}

const withMark = (memory: Memory, slot: number, place: number): Memory => ({
  groups: memory.groups,
  marks: new Map(memory.marks).set(slot, place),
});

function sameChar(left: number | undefined, right: number | undefined, ignoreCase: boolean): boolean {
  if (left === right) return true;
  if (!ignoreCase || left === undefined || right === undefined) return false;
  return String.fromCodePoint(left).toLowerCase() === String.fromCodePoint(right).toLowerCase();
}
