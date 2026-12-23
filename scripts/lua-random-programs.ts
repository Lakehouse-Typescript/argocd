/**
 * Random Lua programs for the comparison with gopher-lua. They are bounded by construction, because the original has
 * no limit for memory: strings grow only by literals, keys are small, and all loops have constant limits.
 */

import type { Program } from '../test/lua/support.ts';

/** Random numbers that are the same on every run (mulberry32). */
class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  below(limit: number): number {
    return Math.floor(this.next() * limit);
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)]!;
  }

  /** Between `min` and `max` items, both included. */
  list(min: number, max: number, make: (index: number) => string): string[] {
    return Array.from({ length: min + this.below(max - min + 1) }, (_, index) => make(index));
  }
}

const NUMBERS = ['0', '1', '2', '3', '5', '10', '-1', '1.5', '0.1', '100', '1e15'];
const STRINGS = ['"a"', '"10"', '"abc"', '""', '"0x1f"', "'x y'", '" 7 "'];
const PLACES = ['t.x', 't.y', 't[1]', 't[2]', '#t', 't.u.v', 'g1', 'g2', 't.f'];
const KEYS = ['1', '2', '3', '4', '"x"', '"y"', '"k"', 'true', '0', '-1', '1.5'];
const OPERATORS = [
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '==',
  '~=',
  '<',
  '>',
  '<=',
  '>=',
  'and',
  'or',
  'and',
  'or',
  '+',
];
const FUNCTIONS = [
  ...['tostring', 'type', 'tonumber', 'select', 'f1', 'f2'],
  ...['math.floor', 'string.len', 'rawget', 'next', 'pcall', 'math.max'],
];
const METHODS = [
  ...['sub(2)', 'upper()', 'find("%d")', 'match("(%a)(.)")', 'gsub("%a", "%0%0")'],
  ...['byte(1, 2)', 'rep(2, 1)', 'len()'],
];
const ITERATORS = ['pairs({1,2,x=3})', 'ipairs({4,5,6})', 'pairs({x=1,y=2})', 'next, {1,2}'];
const MAX_DEPTH = 4;

/** Writes the body of one function. */
class Generator {
  private readonly random: Random;
  private variables: string[];
  private depth: number;
  /** Number for the next name. */
  private serial: number;
  private readonly hasVarargs: boolean;

  constructor(random: Random, variables: string[] = [], depth = 0, serial = 0, hasVarargs = false) {
    this.random = random;
    this.variables = variables;
    this.depth = depth;
    this.serial = serial;
    this.hasVarargs = hasVarargs;
  }

  block(min: number, max: number): string {
    const outer = [...this.variables];
    const text = this.random.list(min, max, () => this.statement()).join('\n');
    this.variables = outer;
    return text;
  }

  private name(prefix: string): string {
    return `${prefix}${this.serial++}`;
  }

  private statement(): string {
    const { random } = this;
    this.depth++;
    try {
      const choice = random.below(this.depth > MAX_DEPTH ? 9 : 22);
      if (choice < 5) {
        const names = random.list(1, 3, () => this.name('v'));
        const text = `local ${names.join(', ')}${random.chance(0.9) ? ` = ${this.expressions(1, 3)}` : ''}`;
        this.variables.push(...names);
        return text;
      }
      if (choice < 8) {
        const targets = [...this.variables, 't.x', 't.y', 't[1]', `t[${random.pick(KEYS)}]`, 'g1', 'g2'];
        return `${random.list(1, 2, () => random.pick(targets)).join(', ')} = ${this.expressions(1, 3)}`;
      }
      if (choice < 9) {
        return `out(${this.expressions(1, 3)})`;
      }
      if (choice < 11) {
        const elseIf = random.chance(0.3) ? `elseif ${this.expression()} then ${this.block(1, 1)}` : '';
        const otherwise = random.chance(0.5) ? `else ${this.block(1, 2)}` : '';
        return `if ${this.expression()} then ${this.block(1, 3)} ${elseIf} ${otherwise} end`;
      }
      if (choice < 13) {
        const variable = this.name('i');
        const step = random.chance(0.3) ? `, ${random.pick(['1', '-1', '0.5', '2'])}` : '';
        const range = `${random.pick(['1', '0', '3', '1.5'])}, ${random.pick(['3', '4', '0', '1'])}${step}`;
        const leave = random.chance(0.2) ? `if ${this.expression()} then break end` : '';
        return `for ${variable} = ${range} do ${this.withVariables([variable])} ${leave} end`;
      }
      if (choice < 15) {
        const names = [this.name('k'), this.name('e')];
        return `for ${names.join(', ')} in ${random.pick(ITERATORS)} do ${this.withVariables(names)} end`;
      }
      if (choice < 16) {
        const counter = this.name('w');
        const condition = `${counter} < ${random.below(4)}`;
        return `do local ${counter} = 0 while ${condition} do ${counter} = ${counter} + 1 ${this.block(1, 2)} end end`;
      }
      if (choice < 17) {
        const counter = this.name('r');
        const flag = this.name('q');
        const body = `${counter} = ${counter} + 1 local ${flag} = ${this.expression()} ${this.block(1, 1)}`;
        return `do local ${counter} = 0 repeat ${body} until ${counter} > ${random.below(3)} or ${flag} end`;
      }
      if (choice < 18) {
        return `do ${this.block(1, 3)} end`;
      }
      if (choice < 20) {
        const name = this.name('h');
        const text = `local function ${name}${this.functionBody()}`;
        this.variables.push(name);
        return text;
      }
      return choice < 21 ? `out(pcall(${this.expressions(0, 3) || 'type'}))` : `t.f = ${this.expression()}`;
    } finally {
      this.depth--;
    }
  }

  /** A block that sees additional variables. */
  private withVariables(names: string[]): string {
    const outer = [...this.variables];
    this.variables.push(...names);
    const text = this.block(1, 3);
    this.variables = outer;
    return text;
  }

  private functionBody(): string {
    const { random } = this;
    const names = random.list(0, 2, (index) => `p${this.serial + 10 + index}`);
    const hasVarargs = random.chance(0.3);
    const variables = [...this.variables.slice(-4), ...names];
    const inner = new Generator(random, variables, this.depth + 1, this.serial + 12, hasVarargs);
    const result = random.chance(0.8) ? ` return ${inner.expressions(1, 3)}` : '';
    const parameters = hasVarargs ? [...names, '...'] : names;
    return `(${parameters.join(', ')}) ${inner.block(1, 3)}${result} end`;
  }

  private expressions(min: number, max: number): string {
    return this.random.list(min, max, () => this.expression()).join(', ');
  }

  private expression(): string {
    const { random } = this;
    this.depth++;
    try {
      const choice = this.depth > MAX_DEPTH ? 0 : random.below(24);
      if (choice < 7) {
        return this.atom();
      }
      if (choice < 8) {
        const literal = random.pick([...STRINGS, '1', '2.5']);
        return random.chance(0.5) ? `(${this.atom()} .. ${literal})` : `(${literal} .. ${this.atom()})`;
      }
      if (choice < 13) {
        return `${this.expression()} ${random.pick(OPERATORS)} ${this.expression()}`;
      }
      if (choice < 14) {
        return `${random.pick(['not ', '-', '#'])}${this.atom()}`;
      }
      if (choice < 16) {
        return `(${this.expression()})`;
      }
      if (choice < 18) {
        return `${random.pick(FUNCTIONS)}(${this.expressions(0, 3)})`;
      }
      if (choice < 19) {
        return `(function${this.functionBody()})(${this.expressions(0, 3)})`;
      }
      if (choice < 20) {
        return `function${this.functionBody()}`;
      }
      if (choice < 21) {
        return `("${random.pick(['hello', 'a,b', 'x1y2'])}"):${random.pick(METHODS)}`;
      }
      return choice < 22 ? `t[${this.expression()}]` : this.atom();
    } finally {
      this.depth--;
    }
  }

  private atom(): string {
    const { random } = this;
    const choice = random.below(20);
    if (choice < 8 && this.variables.length > 0) {
      return random.pick(this.variables);
    }
    if (choice < 10) {
      return random.pick(NUMBERS);
    }
    if (choice < 12) {
      return random.pick(STRINGS);
    }
    if (choice < 13) {
      return random.pick(['true', 'false', 'nil']);
    }
    if (choice < 14 && this.hasVarargs) {
      return '...';
    }
    if (choice < 15) {
      return random.pick(PLACES);
    }
    if (choice < 16) {
      const fields = random.list(0, 3, () => {
        const name = random.pick(['', `${random.pick(['x', 'y', 'k'])} = `, `[${random.pick(KEYS)}] = `]);
        return `${name}${this.expression()}`;
      });
      return `{${fields.join(', ')}}`;
    }
    return String(random.below(9));
  }
}

const PRELUDE = `local O = {}
local function out(...)
  O[#O + 1] = select("#", ...)
  for i = 1, select("#", ...) do
    local v = select(i, ...)
    O[#O + 1] = type(v) == "table" and "T" .. #v or type(v) == "function" and "F" or tostring(v):sub(1, 200)
  end
  if #O > 500 then error("too much") end
end
local t = {10, 20, x = 1, y = "s"} g1 = 1 g2 = "g"
local function f1(a, b) return b, a end
local function f2(...) return ... end
local ok, e = pcall(function()
`;
const EPILOGUE = `
end)
local s = function(v) return tostring(v):sub(1, 99) end
return ok, type(e) == "string" and e or type(e), table.concat(O, "|"), s(t.x), s(t.y), #t, s(g1), s(g2)`;

/** Programs with all kinds of statements and expressions. */
export function randomPrograms(seed: number, count: number): Program[] {
  const random = new Random(seed);
  const programs: Program[] = [];
  while (programs.length < count) {
    const body = new Generator(random).block(4, 9);
    if (body.length <= 4000) {
      programs.push({
        name: `program ${programs.length}`,
        script: PRELUDE + body + EPILOGUE,
        openLibs: true,
      });
    }
  }
  return programs;
}

const PATTERN_PARTS = [
  ...['a', 'b', 'c', '-', '.', '%a', '%d', '%s', '%w', '%A', '%%', '%.', '1', ' ', 'é', '^', '$'],
  ...[
    '[a-c]',
    '[^a]',
    '[%d_]',
    '[a-]',
    '[]a]',
    '[^]]',
    '[%a-z]',
    '[b-a]',
    '[a-c-z]',
    '[',
    ']',
    '%',
    '%f',
    '%x',
  ],
  ...['(', ')', '()', '%1', '%2', '%b()', '*', '+', '-', '?'],
];
const TEXT_PARTS = ['a', 'b', 'c', 'a', 'b', '1', '2', ' ', '(', ')', '-', '.', '_', '%', 'Z', 'é'];
const REPLACEMENT_PARTS = ['x', '%0', '%1', '%2', '%%', 'y'];

/** Programs that apply one random pattern with every function that takes patterns. */
export function randomPatternPrograms(seed: number, count: number): Program[] {
  const random = new Random(seed);
  const quoted = (parts: string[], max: number): string =>
    `"${random.list(1, max, () => random.pick(parts)).join('')}"`;
  return Array.from({ length: count }, (_, index) => {
    const replacement = quoted(REPLACEMENT_PARTS, 3);
    const script = `local s, p = ${quoted(TEXT_PARTS, 12)}, ${quoted(PATTERN_PARTS, 6)}
local r = {}
local function try(f, ...)
  local t = {pcall(f, ...)}
  for i = 1, 5 do r[#r + 1] = tostring(t[i]) end
end
try(string.find, s, p)
try(string.find, s, p, ${random.below(8) - 3})
try(string.match, s, p)
try(string.gsub, s, p, ${replacement})
try(string.gsub, s, p, ${replacement}, ${random.below(4)})
try(string.gsub, s, p, function(a, b) return b end)
try(function()
  for a, b in s:gmatch(p) do r[#r + 1] = tostring(a) .. ":" .. tostring(b) if #r > 60 then break end end
end)
return table.concat(r, "|")`;
    return { name: `pattern ${index}`, script, openLibs: true };
  });
}
