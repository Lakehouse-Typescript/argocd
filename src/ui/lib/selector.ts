/** Label selectors and patterns with `*`, for filters that people type. */

/** Tells whether some labels fit. */
export type LabelTest = (labels: Readonly<Record<string, string>>) => boolean;

const listOf = (text: string): string[] =>
  text
    .replace(/^\(|\)$/g, '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

/** Reads one requirement: `key`, `!key`, `key=value`, `key!=value`, `key in (a, b)` or `key notin (a, b)`. */
export function parseRequirement(text: string): LabelTest {
  const requirement = text.trim();
  const labelOf = (labels: Readonly<Record<string, string>>, key: string): string | undefined =>
    Object.hasOwn(labels, key) ? labels[key] : undefined;
  const set = /^(\S+)\s+(in|notin)\s+(.*)$/.exec(requirement);
  if (set) {
    const [, key = '', operator, values = ''] = set;
    const allowed = new Set<string | undefined>(listOf(values));
    return (labels) => allowed.has(labelOf(labels, key)) === (operator === 'in');
  }
  const equals = requirement.indexOf('=');
  if (equals > 0) {
    const isNegated = requirement[equals - 1] === '!';
    const key = requirement.slice(0, isNegated ? equals - 1 : equals).trim();
    const value = requirement
      .slice(equals + 1)
      .replace(/^=/, '')
      .trim();
    return (labels) => (labelOf(labels, key) === value) !== isNegated;
  }
  if (requirement.startsWith('!')) return (labels) => labelOf(labels, requirement.slice(1)) === undefined;
  return (labels) => labelOf(labels, requirement) !== undefined;
}

/** Compares with a pattern in which `*` stands for any text. Takes linear time for one star, never more than n·m. */
export function matchesPattern(text: string, pattern: string): boolean {
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < text.length) {
    if (j < pattern.length && pattern[j] === '*') {
      star = j++;
      mark = i;
    } else if (j < pattern.length && pattern[j] === text[i]) {
      i++;
      j++;
    } else if (star !== -1) {
      j = star + 1;
      i = ++mark;
    } else return false;
  }
  while (pattern[j] === '*') j++;
  return j === pattern.length;
}
