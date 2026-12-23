/** Regular expressions for `test`, `match` and the functions built on them. They run on RE2, as in gojq. */
import { RE2JS } from 're2js';
import { errorMessage } from '../errors.ts';
import type { Budget } from './budget.ts';
import { JqError } from './errors.ts';
import { faults } from './fault.ts';
import { quote } from './go-strings.ts';
import { countCodePoints } from './paths.ts';

/** Characters times program size that one match may cost; about a second of work at worst. */
const MAX_MATCH_COST = 200_000_000;

const MAX_CACHED = 256;
const cache = new Map<string, RE2JS>();

/** Compiles a pattern, or returns one compiled before. Throws an `Error` with the message of Go's `regexp`. */
export function compilePattern(pattern: string): RE2JS {
  const cached = cache.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RE2JS;
  try {
    compiled = RE2JS.compile(pattern);
  } catch (error) {
    throw new Error(goMessage(errorMessage(error)), { cause: error });
  }
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(pattern, compiled);
  return compiled;
}

/** Go names the empty rest of the pattern where RE2JS names nothing. */
const goMessage = (message: string): string =>
  message.endsWith('trailing backslash at end of expression') ? `${message}: \`\`` : message;

/** Units of work that matching a text of `length` characters costs, or `undefined` when that is too much. */
export function matchCost(regexp: RE2JS, length: number): number | undefined {
  const cost = length * regexp.programSize();
  return cost > MAX_MATCH_COST ? undefined : Math.ceil(cost / 64) + 10;
}

/** Compiles a pattern with jq's flags, or returns what is wrong with it. */
function compileRegexp(source: string, flags: string): RE2JS | string {
  if (/[^gim]/.test(flags)) return `unsupported regular expression flag: ${quote(flags)}`;
  let expression = source;
  if (flags.includes('i')) expression = `(?i)${expression}`;
  if (flags.includes('m')) expression = `(?s)${expression}`;
  try {
    return compilePattern(expression);
  } catch (error) {
    return `invalid regular expression ${quote(expression)}: ${errorMessage(error)}`;
  }
}

/** Implements `_match(re; flags; testing)`: a boolean when testing, a list of match objects otherwise. */
export function matchRegexp(
  budget: Budget,
  input: unknown,
  source: unknown,
  flags: unknown,
  testing: unknown,
): unknown {
  const name = testing === true ? 'test' : 'match';
  if (
    (flags !== null && typeof flags !== 'string') ||
    typeof input !== 'string' ||
    typeof source !== 'string'
  ) {
    return faults.type2(name, input, source, flags);
  }
  budget.step(source.length);
  const regexp = compileRegexp(source, flags ?? '');
  if (typeof regexp === 'string') return faults.message(regexp);
  const cost = matchCost(regexp, input.length);
  if (cost === undefined) {
    throw new JqError('budget', 'regular expression is too expensive for the length of its input');
  }
  budget.step(cost);
  const matcher = regexp.matcher(input);
  if (testing === true) return matcher.find();

  const names: (string | null)[] = new Array(regexp.groupCount() + 1).fill(null);
  for (const [group, index] of Object.entries(regexp.namedGroups())) names[index] = group;
  const position = new Positions(input);
  const matches: unknown[] = [];
  let previousEnd = -1;
  while (matcher.find()) {
    budget.step(10 + names.length);
    const start = matcher.start();
    const end = matcher.end();
    // Go does not report an empty match right after another match.
    if (start === end && start === previousEnd) continue;
    previousEnd = end;
    const offset = position.of(start);
    const captures: unknown[] = [];
    for (let i = 1; i < names.length; i++) {
      const from = matcher.start(i);
      const text = from < 0 ? null : input.slice(from, matcher.end(i));
      captures.push({
        name: names[i],
        offset: text === null ? -1 : offset + countCodePoints(input.slice(start, from)),
        length: text === null ? 0 : countCodePoints(text),
        string: text,
      });
    }
    const string = input.slice(start, end);
    budget.allocate(200 * names.length + string.length);
    matches.push({ offset, length: countCodePoints(string), string, captures });
    if (!(flags ?? '').includes('g')) break;
  }
  return matches;
}

/** Converts UTF-16 positions, given in increasing order, to counts of code points. */
class Positions {
  private readonly text: string;
  private unit = 0;
  private codePoint = 0;

  constructor(text: string) {
    this.text = text;
  }

  of(unit: number): number {
    this.codePoint += countCodePoints(this.text.slice(this.unit, unit));
    this.unit = unit;
    return this.codePoint;
  }
}
