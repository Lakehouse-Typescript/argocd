/** Label selectors, both as text (`app=web,tier in (a,b)`) and as objects. */
import type { LabelSelector } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { compareStrings } from '../json/index.ts';

type Operator = '=' | '==' | '!=' | 'in' | 'notin' | 'exists' | '!' | '>' | '<';
type Requirement = { key: string; operator: Operator; values: readonly string[] };

/** Decides whether a set of labels is selected. */
export class Selector {
  readonly #requirements: readonly Requirement[];

  constructor(requirements: readonly Requirement[]) {
    this.#requirements = [...requirements].sort((a, b) => compareStrings(a.key, b.key));
  }

  /** True when it selects everything. */
  get isEmpty(): boolean {
    return this.#requirements.length === 0;
  }

  /** True when the labels fulfil every requirement. */
  matches(labels: Readonly<Record<string, string>>): boolean {
    return this.#requirements.every((requirement) => fulfils(requirement, labels));
  }

  /** The text form, as Kubernetes takes it in `labelSelector` parameters. */
  toString(): string {
    return this.#requirements.map(textOf).join(',');
  }
}

/** Selects everything. */
export const EVERYTHING = new Selector([]);

function fulfils({ key, operator, values }: Requirement, labels: Readonly<Record<string, string>>): boolean {
  const value = Object.hasOwn(labels, key) ? labels[key] : undefined;
  switch (operator) {
    case 'exists':
      return value !== undefined;
    case '!':
      return value === undefined;
    case 'notin':
    case '!=':
      return value === undefined || !values.includes(value);
    case '>':
    case '<': {
      if (value === undefined || !isInt64(value)) return false;
      const limit = BigInt(values[0] ?? '0');
      return operator === '>' ? BigInt(value) > limit : BigInt(value) < limit;
    }
    default:
      return value !== undefined && values.includes(value);
  }
}

function textOf({ key, operator, values }: Requirement): string {
  switch (operator) {
    case 'exists':
      return key;
    case '!':
      return `!${key}`;
    case 'in':
    case 'notin':
      return `${key} ${operator} (${[...values].sort(compareStrings).join(',')})`;
    default:
      return `${key}${operator}${values[0]}`;
  }
}

const isInt64 = (text: string): boolean =>
  /^[+-]?\d{1,19}$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text);

// ---------------------------------------------------------------------------------------------------------------
// Validation

const NAME = /^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/;
const SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** True for a valid label or annotation key: `name` or `prefix.example.com/name`. */
export function isLabelKey(key: string): boolean {
  const parts = key.split('/');
  const name = parts.pop() ?? '';
  const [prefix, ...more] = parts;
  if (more.length > 0 || name.length > 63 || !NAME.test(name)) return false;
  return prefix === undefined || (prefix.length <= 253 && SUBDOMAIN.test(prefix));
}

/** True for a valid label value; the empty one is valid too. */
export const isLabelValue = (value: string): boolean =>
  value === '' || (value.length <= 63 && NAME.test(value));

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

function requirement(key: string, operator: Operator, values: readonly string[]): Requirement {
  if (!isLabelKey(key))
    throw invalid(`unable to parse requirement: ${JSON.stringify(key)} is not a valid label key`);
  for (const value of values) {
    if (!isLabelValue(value))
      throw invalid(`unable to parse requirement: ${JSON.stringify(value)} is not a valid label value`);
    if ((operator === '<' || operator === '>') && !isInt64(value))
      throw invalid("unable to parse requirement: for 'Gt', 'Lt' operators, the value must be an integer");
  }
  return { key, operator, values };
}

// ---------------------------------------------------------------------------------------------------------------
// Text form

const SYMBOLS = ['==', '!=', '=', '!', ',', '(', ')', '>', '<'];

/** Splits the text into symbols and words; words end at whitespace and at symbols. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const word = /[^\s=!(),<>]+/y;
  let position = 0;
  while (position < text.length) {
    const rest = text.slice(position, position + 2);
    const symbol = SYMBOLS.find((candidate) => rest.startsWith(candidate));
    word.lastIndex = position;
    const token = symbol ?? word.exec(text)?.[0];
    if (token) tokens.push(token);
    position += token?.length ?? 1;
  }
  return tokens;
}

/** Parses a selector such as `app=web,tier in (a,b),!legacy`. Throws INVALID_ARGUMENT. */
export function parseSelector(text: string): Selector {
  const tokens = tokenize(text);
  let position = 0;
  const peek = (): string | undefined => tokens[position];
  const isWord = (token: string | undefined): token is string =>
    token !== undefined && !SYMBOLS.includes(token);
  const unexpected = (expected: string, token = peek()): ArgoError =>
    invalid(`found '${token ?? ''}', expected: ${expected}`);

  const list = (): string[] => {
    if (peek() !== '(') throw unexpected("'('");
    position++;
    const values = [''];
    for (;;) {
      const token = peek();
      position++;
      if (token === ')') return [...new Set(values)];
      if (token === ',') values.push('');
      else if (isWord(token) && values.at(-1) === '') values[values.length - 1] = token;
      else throw unexpected("',' or ')'", token);
    }
  };
  const single = (): string[] => {
    const token = peek();
    if (token === undefined || token === ',') return [''];
    if (!isWord(token)) throw unexpected('identifier');
    position++;
    return [token];
  };
  const next = (): Requirement => {
    const negated = peek() === '!';
    if (negated) position++;
    const key = peek();
    if (!isWord(key)) throw unexpected('identifier');
    position++;
    const operator = peek();
    if (negated || operator === undefined || operator === ',')
      return requirement(key, negated ? '!' : 'exists', []);
    position++;
    if (operator === 'in' || operator === 'notin') return requirement(key, operator, list());
    if (operator === '=' || operator === '==' || operator === '!=' || operator === '<' || operator === '>')
      return requirement(key, operator, single());
    throw unexpected('in, notin, =, ==, !=, gt, lt', operator);
  };

  const requirements: Requirement[] = [];
  while (position < tokens.length) {
    if (!isWord(peek()) && peek() !== '!') throw unexpected("!, identifier, or 'end of string'");
    requirements.push(next());
    if (position === tokens.length) break;
    if (peek() !== ',') throw unexpected("',' or 'end of string'");
    position++;
    if (!isWord(peek()) && peek() !== '!') throw unexpected("identifier after ','");
  }
  return new Selector(requirements);
}

// ---------------------------------------------------------------------------------------------------------------
// Object form

const OPERATORS = { In: 'in', NotIn: 'notin', Exists: 'exists', DoesNotExist: '!' } as const;

/** Reads a `LabelSelector` object. An empty one selects everything. Throws INVALID_ARGUMENT. */
export function selectorOf(selector: LabelSelector): Selector {
  const equal = Object.entries(selector.matchLabels ?? {}).map(([key, value]) =>
    requirement(key, '=', [value]),
  );
  const expressions = (selector.matchExpressions ?? []).map(({ key, operator, values = [] }) => {
    if (!Object.hasOwn(OPERATORS, operator))
      throw invalid(`${JSON.stringify(operator)} is not a valid label selector operator`);
    const needsValues = operator === 'In' || operator === 'NotIn';
    if (needsValues !== values.length > 0)
      throw invalid(
        needsValues
          ? "for 'in', 'notin' operators, values set can't be empty"
          : 'values set must be empty for exists and does not exist',
      );
    return requirement(key, OPERATORS[operator], values);
  });
  return new Selector([...equal, ...expressions]);
}
