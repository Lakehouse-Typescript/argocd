/** Label selectors, both as text (`app=web,tier in (a,b)`) and as objects. */
import type { LabelSelector } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { compareStrings, stringifyJson } from '../json/index.ts';
import { labelKeyErrors, labelValueErrors } from './labels.ts';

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

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** A problem with a field; one that has no name is `<nil>` in Go. */
const problem = (field: string, value: string | readonly string[] | null, detail: string): string =>
  `${field}: Invalid value: ${typeof value === 'string' ? quote(value) : stringifyJson(value)}: ${detail}`;

const VALUE_COUNT: Partial<Record<Operator, [isRight: (count: number) => boolean, detail: string]>> = {
  in: [(count) => count > 0, "for 'in', 'notin' operators, values set can't be empty"],
  notin: [(count) => count > 0, "for 'in', 'notin' operators, values set can't be empty"],
  exists: [(count) => count === 0, 'values set must be empty for exists and does not exist'],
  '!': [(count) => count === 0, 'values set must be empty for exists and does not exist'],
};

/** Checks everything and reports all problems at once. */
function requirement(
  key: string,
  operator: Operator,
  values: readonly string[],
  hasAnyValue = false,
): Requirement {
  const problems: string[] = [];
  const keyErrors = labelKeyErrors(key);
  if (keyErrors.length > 0) problems.push(problem('key', key, keyErrors.join('; ')));
  const [isRight, detail] = VALUE_COUNT[operator] ?? [];
  // A list of Go that has never got a value is written as null.
  if (isRight?.(values.length) === false)
    problems.push(problem('values', values.length > 0 ? values : null, detail ?? ''));
  if (operator === '<' || operator === '>')
    for (const [index, value] of values.entries())
      if (!isInt64(value))
        problems.push(
          problem(`values[${index}]`, value, "for 'Gt', 'Lt' operators, the value must be an integer"),
        );
  if (!hasAnyValue)
    for (const [index, value] of values.entries()) {
      const errors = labelValueErrors(value);
      if (errors.length > 0) problems.push(problem(`values[${index}][${key}]`, value, errors.join('; ')));
    }
  const [first, ...more] = new Set(problems);
  if (first !== undefined) throw invalid(more.length === 0 ? first : `[${[first, ...more].join(', ')}]`);
  return { key, operator, values };
}

// ---------------------------------------------------------------------------------------------------------------
// Text form

const WORD = /[^ \t\r\n=!(),<>\0]+/y;
const SYMBOL = /==|!=|[=!(),<>]/y;
const SPACE = /[ \t\r\n]*/y;

/** Splits the text into symbols and words, and an empty token at the end. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let position = 0;
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = position;
    const [found] = pattern.exec(text) ?? [];
    position += found?.length ?? 0;
    return found;
  };
  for (;;) {
    take(SPACE);
    const token = take(SYMBOL) ?? take(WORD);
    if (token === undefined) return [...tokens, ''];
    tokens.push(token);
    // The original takes the character for the end of a word, but only at the start of one for the end of the text.
    if (text[position] === '\0') position++;
  }
}

const isWord = (token: string): boolean => token !== '' && !/^[=!(),<>]/.test(token);
const isOperator = (token: string): token is Operator =>
  ['in', 'notin', '=', '==', '!=', '>', '<'].includes(token);

/** Reads the text form of a selector as the parser of Kubernetes does. */
class SelectorParser {
  readonly #tokens: readonly string[];
  #position = 0;

  constructor(text: string) {
    this.#tokens = tokenize(text);
  }

  parse(): Selector {
    const requirements: Requirement[] = [];
    while (this.#next !== '') {
      if (!this.#startsRequirement) throw invalid(found(this.#next, "!, identifier, or 'end of string'"));
      requirements.push(this.#requirement());
      const token = this.#take();
      if (token === '') break;
      if (token !== ',') throw invalid(found(token, "',' or 'end of string'"));
      if (!this.#startsRequirement) throw invalid(found(this.#next, "identifier after ','"));
    }
    return new Selector(requirements);
  }

  get #next(): string {
    return this.#tokens[this.#position] ?? '';
  }

  get #startsRequirement(): boolean {
    return this.#next === '!' || isWord(this.#next);
  }

  #take(): string {
    const token = this.#next;
    this.#position++;
    return token;
  }

  #requirement(): Requirement {
    const fail = (message: string): ArgoError => invalid(`unable to parse requirement: ${message}`);
    try {
      const isNegated = this.#next === '!';
      if (isNegated) this.#take();
      const key = this.#take();
      if (!isWord(key)) throw invalid(found(key, 'identifier'));
      const errors = labelKeyErrors(key);
      if (errors.length > 0) throw invalid(problem('<nil>', key, errors.join('; ')));
      if (isNegated) return requirement(key, '!', []);
      if (this.#next === '' || this.#next === ',') return requirement(key, 'exists', []);
      const operator = this.#take();
      if (!isOperator(operator)) throw invalid(found(operator, 'in, notin, =, ==, !=, gt, lt'));
      const values = operator === 'in' || operator === 'notin' ? this.#list() : this.#single();
      return requirement(key, operator, [...new Set(values)].sort(compareStrings));
    } catch (error) {
      throw error instanceof ArgoError ? fail(error.message) : error;
    }
  }

  #list(): string[] {
    const open = this.#take();
    if (open !== '(') throw invalid(`found '${open}' expected: '('`);
    if (this.#next === ')') {
      this.#take();
      return [''];
    }
    if (this.#next !== ',' && !isWord(this.#next)) throw invalid(found(this.#next, "',', ')' or identifier"));
    const values: string[] = [];
    for (;;) {
      const token = this.#take();
      if (isWord(token)) {
        values.push(token);
        if (this.#next !== ',' && this.#next !== ')') throw invalid(found(this.#next, "',' or ')'"));
      } else if (token === ',') {
        // An empty value before, between or after commas.
        if (values.length === 0 || this.#next === ',' || this.#next === ')') values.push('');
      } else throw invalid(found(token, "',', or identifier"));
      if (this.#next === ')') {
        this.#take();
        return values;
      }
    }
  }

  #single(): string[] {
    if (this.#next === '' || this.#next === ',') return [''];
    const token = this.#take();
    if (!isWord(token)) throw invalid(found(token, 'identifier'));
    return [token];
  }
}

const found = (token: string, expected: string): string => `found '${token}', expected: ${expected}`;

/** Parses a selector such as `app=web,tier in (a,b),!legacy`. Throws INVALID_ARGUMENT. */
export const parseSelector = (text: string): Selector => new SelectorParser(text).parse();

// ---------------------------------------------------------------------------------------------------------------
// Object form

const OPERATORS = { In: 'in', NotIn: 'notin', Exists: 'exists', DoesNotExist: '!' } as const;

/** Options of {@link selectorOf}. */
export interface SelectorOptions {
  /**
   * Also accept values that cannot be label values, such as URLs. That is how the parameters of generators are
   * selected.
   */
  anyValue?: boolean;
}

/** Reads a `LabelSelector` object. An empty one selects everything. Throws INVALID_ARGUMENT. */
export function selectorOf(
  { matchLabels = {}, matchExpressions = [] }: LabelSelector,
  { anyValue = false }: SelectorOptions = {},
): Selector {
  const equal = Object.entries(matchLabels).map(([key, value]) => requirement(key, '=', [value], anyValue));
  const expressions = matchExpressions.map(({ key = '', operator, values = [] }) => {
    if (operator === undefined || !Object.hasOwn(OPERATORS, operator))
      throw invalid(
        `${quote(operator ?? '')} is not a valid ${anyValue ? 'pod' : 'label'} selector operator`,
      );
    return requirement(key, OPERATORS[operator], values, anyValue);
  });
  return new Selector([...equal, ...expressions]);
}
