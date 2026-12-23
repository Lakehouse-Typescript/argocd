/**
 * Lua patterns: a port of gopher-lua's `pm` package, which compiles a pattern to instructions for a backtracking
 * matcher. The recursion of the original is an explicit stack here.
 */

import { chargeBytes, chargeSteps } from './limits.ts';

/** An error in a pattern, or a match that needs too much backtracking. */
export class PatternError {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

/**
 * Positions of one match. The entries 2i and 2i+1 are start and end of capture i, capture 0 being the whole match.
 * Each is a position shifted left by one; the lowest bit marks a position capture.
 */
export type Match = number[];

export const positionOf = (match: Match, index: number): number => match[index]! >>> 1;
export const isPositionCapture = (match: Match, index: number): boolean => (match[index]! & 1) === 1;

const EOS = -1;
const MAX_DEPTH = 1_000_000;
/** Matcher steps between two charges to the script's budget. */
const CHARGE_SLICE = 1024;

const OP = {
  char: 0,
  match: 1,
  tailMatch: 2,
  jump: 3,
  split: 4,
  save: 5,
  position: 6,
  brace: 7,
  number: 8,
} as const;

/** A set of bytes: one entry per byte, 1 for members. */
type ByteSet = Uint8Array;

interface Instruction {
  op: number;
  set: ByteSet;
  a: number;
  b: number;
}

type Item =
  | { kind: 'single'; set: ByteSet }
  | { kind: 'repeat'; type: number; set: ByteSet }
  | { kind: 'position' }
  | { kind: 'capture'; items: Item[] }
  | { kind: 'number'; index: number }
  | { kind: 'brace'; open: number; close: number };

/** Parsed class. Only a literal character can be the end of a range. */
interface CharacterClass {
  set: ByteSet;
  /** The byte, if the class is a single one; else -1. */
  literal: number;
  /** First and last byte of a range inside a set. */
  range?: [number, number] | undefined;
}

const NO_SET: ByteSet = new Uint8Array(256);
const ANY: ByteSet = new Uint8Array(256).fill(1);

const LETTER_CLASSES: Record<string, (ch: number) => boolean> = {
  a: (ch) => (ch | 32) >= 97 && (ch | 32) <= 122 && ch < 128,
  c: (ch) => ch < 32 || ch === 127,
  d: (ch) => ch >= 48 && ch <= 57,
  l: (ch) => ch >= 97 && ch <= 122,
  p: (ch) =>
    (ch >= 0x21 && ch <= 0x2f) ||
    (ch >= 0x3a && ch <= 0x40) ||
    (ch >= 0x5b && ch <= 0x60) ||
    (ch >= 0x7b && ch <= 0x7e),
  s: (ch) => ch === 32 || (ch >= 9 && ch <= 13),
  u: (ch) => ch >= 65 && ch <= 90,
  w: (ch) => (ch >= 48 && ch <= 57) || ((ch | 32) >= 97 && (ch | 32) <= 122 && ch < 128),
  x: (ch) => (ch >= 48 && ch <= 57) || ((ch | 32) >= 97 && (ch | 32) <= 102 && ch < 128),
  z: (ch) => ch === 0,
};

const singles = new Map<number, ByteSet>();
const escapes = new Map<number, ByteSet>();

function singleSet(ch: number): ByteSet {
  let set = singles.get(ch);
  if (set === undefined) {
    set = new Uint8Array(256);
    if (ch >= 0) {
      set[ch] = 1;
    }
    singles.set(ch, set);
  }
  return set;
}

/** The set for `%x`; an upper-case letter negates a class, any other character stands for itself. */
function escapeSet(ch: number): ByteSet {
  let set = escapes.get(ch);
  if (set === undefined) {
    const letter = ch < 0 ? '' : String.fromCharCode(ch);
    const test = Object.hasOwn(LETTER_CLASSES, letter.toLowerCase())
      ? LETTER_CLASSES[letter.toLowerCase()]
      : undefined;
    if (test === undefined) {
      set = singleSet(ch);
    } else {
      const negate = letter !== letter.toLowerCase();
      set = Uint8Array.from({ length: 256 }, (_, byte) => (test(byte) === negate ? 0 : 1));
    }
    escapes.set(ch, set);
  }
  return set;
}

/** Reads the pattern. Keeps the original's state machine, because error messages contain its position. */
class Scanner {
  position = 0;
  started = false;
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  next(): number {
    if (this.started) {
      this.position = this.nextPosition();
    } else {
      this.started = true;
      if (this.text === '') {
        this.position = EOS;
      }
    }
    return this.position === EOS ? EOS : this.text.charCodeAt(this.position);
  }

  nextPosition(): number {
    if (this.position === EOS || this.position >= this.text.length - 1) {
      return EOS;
    }
    return this.started ? this.position + 1 : 0;
  }

  peek(): number {
    const atEnd = this.position === EOS;
    const ch = this.next();
    if (!atEnd) {
      if (this.position === EOS) {
        this.position = this.text.length - 1;
      } else {
        this.position--;
        if (this.position < 0) {
          this.position = 0;
          this.started = false;
        }
      }
    }
    return ch;
  }

  error(message: string): PatternError {
    return new PatternError(`${message} at ${this.position === EOS ? 'EOS' : this.position}`);
  }
}

const CH = {
  dollar: 36,
  percent: 37,
  open: 40,
  close: 41,
  star: 42,
  plus: 43,
  minus: 45,
  dot: 46,
  question: 63,
  openBracket: 91,
  closeBracket: 93,
  caret: 94,
} as const;

function parseClass(scanner: Scanner, allowSet: boolean): CharacterClass {
  const ch = scanner.next();
  switch (ch) {
    case CH.percent:
      return { set: escapeSet(scanner.next()), literal: -1 };
    case CH.dot:
      return allowSet ? { set: ANY, literal: -1 } : { set: singleSet(ch), literal: ch };
    case CH.openBracket:
      return allowSet ? { set: parseSet(scanner), literal: -1 } : { set: singleSet(ch), literal: ch };
    case EOS:
      throw scanner.error('unexpected EOS');
    default:
      return { set: singleSet(ch), literal: ch };
  }
}

function parseSet(scanner: Scanner): ByteSet {
  const set: ByteSet = new Uint8Array(256);
  const isNegated = scanner.peek() === CH.caret;
  if (isNegated) {
    scanner.next();
  }
  /** The last class; not in the set yet, because it may turn out to be the start of a range. */
  let last: CharacterClass | undefined;
  let isRange = false;
  for (;;) {
    const ch = scanner.peek();
    if (ch === EOS) {
      throw scanner.error('unexpected EOS');
    }
    if (ch === CH.closeBracket && last !== undefined) {
      scanner.next();
      break;
    }
    if (ch === CH.minus && last !== undefined) {
      scanner.next();
      isRange = true;
      continue;
    }
    const next = parseClass(scanner, false);
    if (isRange && last !== undefined) {
      // Only two plain characters make a range; anything else matches nothing.
      const isValid = last.literal >= 0 && next.literal >= 0;
      last = { set: NO_SET, literal: -1, range: isValid ? [last.literal, next.literal] : undefined };
      isRange = false;
    } else {
      addClass(set, last);
      last = next;
    }
  }
  addClass(set, last);
  if (isRange) {
    set[CH.minus] = 1;
  }
  return isNegated ? set.map((bit) => 1 - bit) : set;
}

function addClass(set: ByteSet, item: CharacterClass | undefined): void {
  if (item === undefined) {
    return;
  }
  if (item.literal >= 0) {
    set[item.literal] = 1;
  } else if (item.range !== undefined) {
    set.fill(1, item.range[0], item.range[1] + 1);
  } else if (item.set !== NO_SET) {
    for (let byte = 0; byte < 256; byte++) {
      set[byte]! |= item.set[byte]!;
    }
  }
}

interface ParsedPattern {
  items: Item[];
  isAnchored: boolean;
  mustEnd: boolean;
}

/** Limit for nested captures, which protects the native stack. */
const MAX_NESTING = 200;

function parseSequence(scanner: Scanner, depth: number): ParsedPattern {
  if (depth > MAX_NESTING) {
    throw new PatternError('pattern/input too complex');
  }
  const isTop = depth === 0;
  const items: Item[] = [];
  let isAnchored = false;
  let mustEnd = false;
  if (isTop && scanner.peek() === CH.caret) {
    scanner.next();
    isAnchored = true;
  }
  for (;;) {
    const ch = scanner.peek();
    switch (ch) {
      case CH.percent:
        items.push(parseEscape(scanner));
        break;
      case CH.dot:
      case CH.openBracket:
      case CH.closeBracket:
        items.push({ kind: 'single', set: parseClass(scanner, true).set });
        break;
      case CH.close:
        if (isTop) {
          throw scanner.error("invalid ')'");
        }
        return { items, isAnchored, mustEnd };
      case CH.open:
        items.push(parseCapture(scanner, depth));
        break;
      case CH.star:
      case CH.plus:
      case CH.minus:
      case CH.question: {
        scanner.next();
        const last = items.at(-1);
        if (last?.kind === 'single') {
          items[items.length - 1] = { kind: 'repeat', type: ch, set: last.set };
        } else {
          items.push({ kind: 'single', set: singleSet(ch) });
        }
        break;
      }
      case CH.dollar: {
        const next = scanner.nextPosition();
        if (isTop && (next === scanner.text.length - 1 || next === EOS)) {
          mustEnd = true;
        } else {
          items.push({ kind: 'single', set: singleSet(ch) });
        }
        scanner.next();
        break;
      }
      case EOS:
        scanner.next();
        return { items, isAnchored, mustEnd };
      default:
        scanner.next();
        items.push({ kind: 'single', set: singleSet(ch) });
    }
  }
}

function parseEscape(scanner: Scanner): Item {
  const { position, started } = scanner;
  scanner.next();
  const ch = scanner.peek();
  if (ch === 48) {
    throw scanner.error('invalid capture index');
  }
  if (ch >= 49 && ch <= 57) {
    return { kind: 'number', index: scanner.next() - 48 };
  }
  if (ch === 98) {
    scanner.next();
    return { kind: 'brace', open: scanner.next(), close: scanner.next() };
  }
  scanner.position = position;
  scanner.started = started;
  return { kind: 'single', set: parseClass(scanner, true).set };
}

function parseCapture(scanner: Scanner, depth: number): Item {
  scanner.next();
  if (scanner.peek() === CH.close) {
    scanner.next();
    return { kind: 'position' };
  }
  const { items } = parseSequence(scanner, depth + 1);
  if (scanner.peek() !== CH.close) {
    throw scanner.error('unfinished capture');
  }
  scanner.next();
  return { kind: 'capture', items };
}

interface Program {
  code: Instruction[];
  isAnchored: boolean;
}

const instruction = (op: number, a = -1, b = -1, set: ByteSet = NO_SET): Instruction => ({ op, set, a, b });

function compile(pattern: string): Program {
  const { items, isAnchored, mustEnd } = parseSequence(new Scanner(pattern), 0);
  const code: Instruction[] = [instruction(OP.save, 0)];
  let capture = 2;
  const emit = (sequence: Item[]): void => {
    for (const item of sequence) {
      const at = code.length;
      switch (item.kind) {
        case 'single':
          code.push(instruction(OP.char, -1, -1, item.set));
          break;
        case 'repeat': {
          const step = instruction(OP.char, -1, -1, item.set);
          if (item.type === CH.star) {
            code.push(instruction(OP.split, at + 1, at + 3), step, instruction(OP.jump, at));
          } else if (item.type === CH.plus) {
            code.push(step, instruction(OP.split, at, at + 2));
          } else if (item.type === CH.minus) {
            code.push(instruction(OP.split, at + 3, at + 1), step, instruction(OP.jump, at));
          } else {
            code.push(instruction(OP.split, at + 1, at + 2), step);
          }
          break;
        }
        case 'position':
          code.push(instruction(OP.position, capture));
          capture += 2;
          break;
        case 'capture': {
          const start = capture;
          capture += 2;
          code.push(instruction(OP.save, start));
          emit(item.items);
          code.push(instruction(OP.save, start + 1));
          break;
        }
        case 'brace':
          code.push(instruction(OP.brace, item.open, item.close));
          break;
        case 'number':
          code.push(instruction(OP.number, item.index));
          break;
      }
    }
  };
  emit(items);
  code.push(instruction(OP.save, 1), instruction(mustEnd ? OP.tailMatch : OP.match));
  return { code, isAnchored };
}

const CACHE_SIZE = 256;
const cache = new Map<string, Program>();

function compileCached(pattern: string): Program {
  let program = cache.get(pattern);
  if (program === undefined) {
    chargeSteps(pattern.length * 4);
    chargeBytes(pattern.length * 64);
    program = compile(pattern);
    if (pattern.length <= 256) {
      if (cache.size >= CACHE_SIZE) {
        cache.clear();
      }
      cache.set(pattern, program);
    }
  }
  return program;
}

/** Backtracking stack, reused between matches: pairs of an instruction, or ~capture index, and a position. */
const stack: number[] = [];

/** Runs the matcher at one position. Returns the end of the match, or -1. */
function matchAt(text: string, code: Instruction[], start: number, captures: Match): number {
  let pc = 0;
  let at = start;
  let work = 0;
  let depth = 0;
  for (;;) {
    if (++work >= CHARGE_SLICE) {
      chargeSteps(work);
      work = 0;
    }
    const inst = code[pc]!;
    let failed = false;
    switch (inst.op) {
      case 0: // char
        if (at < text.length && inst.set[text.charCodeAt(at)] === 1) {
          pc++;
          at++;
        } else {
          failed = true;
        }
        break;
      case 1: // match
        chargeSteps(work);
        return at;
      case 2: // tailMatch
        if (at >= text.length) {
          chargeSteps(work);
          return at;
        }
        failed = true;
        break;
      case 3: // jump
        pc = inst.a;
        break;
      case 4: // split
        stack[depth] = inst.b;
        stack[depth + 1] = at;
        depth += 2;
        pc = inst.a;
        break;
      case 5: // save
        while (captures.length <= inst.a) {
          captures.push(0);
        }
        stack[depth] = ~inst.a;
        stack[depth + 1] = captures[inst.a]!;
        depth += 2;
        captures[inst.a] = at << 1;
        pc++;
        break;
      case 6: // position
        while (captures.length <= inst.a + 1) {
          captures.push(0);
        }
        captures[inst.a] = ((at + 1) << 1) | 1;
        captures[inst.a + 1] = ((at + 1) << 1) | 1;
        pc++;
        break;
      case 7: {
        // brace
        const end = matchBraces(text, at, inst.a, inst.b);
        work += (end < 0 ? text.length : end) - at;
        if (end < 0) {
          failed = true;
        } else {
          pc++;
          at = end;
        }
        break;
      }
      default: {
        // number
        const index = inst.a * 2;
        if (index >= captures.length - 1) {
          throw new PatternError('invalid capture index');
        }
        const captured = text.slice(positionOf(captures, index), positionOf(captures, index + 1));
        work += captured.length;
        if (text.startsWith(captured, at)) {
          pc++;
          at += captured.length;
        } else {
          failed = true;
        }
      }
    }
    if (depth > MAX_DEPTH * 2 - 2) {
      throw new PatternError('pattern/input too complex');
    }
    if (failed) {
      let resume = -1;
      while (depth > 0) {
        depth -= 2;
        const target = stack[depth]!;
        if (target >= 0) {
          resume = target;
          break;
        }
        captures[~target] = stack[depth + 1]!;
      }
      if (resume < 0) {
        chargeSteps(work);
        return -1;
      }
      pc = resume;
      at = stack[depth + 1]!;
    }
  }
}

/** Matches `%bxy`. Returns the position after the closing character, or -1. */
function matchBraces(text: string, start: number, open: number, close: number): number {
  if (start >= text.length || text.charCodeAt(start) !== open) {
    return -1;
  }
  let count = 1;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === close) {
      count--;
    }
    if (count === 0) {
      return i + 1;
    }
    if (ch === open) {
      count++;
    }
  }
  return -1;
}

/**
 * Finds matches from `offset` on, at most `limit` (-1: all). Throws a {@link PatternError}. A limit of 0 only has an
 * effect if there is no match at the first position, as in the original.
 */
export function findMatches(pattern: string, text: string, offset: number, limit: number): Match[] {
  const { code, isAnchored } = compileCached(pattern);
  const matches: Match[] = [];
  for (let at = offset; at <= text.length; ) {
    const captures: Match = [];
    const end = matchAt(text, code, at, captures);
    at++;
    if (end >= 0) {
      at = Math.max(at, end);
      chargeBytes(64 + captures.length * 8);
      matches.push(captures);
    }
    if (matches.length === limit || isAnchored) {
      break;
    }
  }
  return matches;
}
