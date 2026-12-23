/** Label selectors with the error messages of Kubernetes. */
import type { LabelSelector } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { byteLength } from '../gotemplate/text.ts';
import { stringifyJson } from '../json/index.ts';
import { Selector } from '../kube/selector.ts';

type Requirement = ConstructorParameters<typeof Selector>[0][number];

/** Options of {@link labelSelector}. */
export interface LabelSelectorOptions {
  /**
   * Also accept values that cannot be label values, such as URLs. That is how the parameters of generators are
   * selected.
   */
  anyValue?: boolean;
}

/** Reads a label selector. An empty one selects everything. Throws INVALID_ARGUMENT. */
export function labelSelector(
  selector: LabelSelector,
  { anyValue = false }: LabelSelectorOptions = {},
): Selector {
  const requirements = Object.entries(selector.matchLabels ?? {}).map(([key, value]) =>
    requirement(key, '=', [value], anyValue),
  );
  for (const { key, operator, values = [] } of selector.matchExpressions ?? []) {
    const known = Object.hasOwn(OPERATORS, operator) ? OPERATORS[operator] : undefined;
    if (known === undefined) {
      const kind = anyValue ? 'pod' : 'label';
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `${quote(operator ?? '')} is not a valid ${kind} selector operator`,
      );
    }
    requirements.push(requirement(key ?? '', known, values, anyValue));
  }
  return new Selector(requirements);
}

const OPERATORS = { In: 'in', NotIn: 'notin', Exists: 'exists', DoesNotExist: '!' } as const;

function requirement(
  key: string,
  operator: Requirement['operator'],
  values: string[],
  anyValue: boolean,
): Requirement {
  const errors: string[] = [];
  const invalid = (field: string, value: unknown, detail: string): void => {
    const shown = typeof value === 'string' ? quote(value) : stringifyJson(value);
    errors.push(`${field}: Invalid value: ${shown}: ${detail}`);
  };
  const keyErrors = labelKeyErrors(key);
  if (keyErrors.length > 0) invalid('key', key, keyErrors.join('; '));
  const needsValues = operator === 'in' || operator === 'notin';
  // A nil slice is written as null.
  if (needsValues && values.length === 0)
    invalid('values', null, "for 'in', 'notin' operators, values set can't be empty");
  if ((operator === 'exists' || operator === '!') && values.length > 0)
    invalid('values', values, 'values set must be empty for exists and does not exist');
  if (!anyValue)
    values.forEach((value, index) => {
      const problems = labelValueErrors(value);
      if (problems.length > 0) invalid(`values[${index}][${key}]`, value, problems.join('; '));
    });
  const unique = [...new Set(errors)];
  if (unique.length > 0)
    throw new ArgoError(
      'INVALID_ARGUMENT',
      unique.length === 1 ? (unique[0] ?? '') : `[${unique.join(', ')}]`,
    );
  return { key, operator, values };
}

const NAME = '([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]';
const SUBDOMAIN = '[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*';
const NAME_PATTERN = new RegExp(`^${NAME}$`);
const SUBDOMAIN_PATTERN = new RegExp(`^${SUBDOMAIN}$`);
const NAME_HINT = `must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '${NAME}')`;
const VALUE_HINT = `a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyValue',  or 'my_value',  or '12345', regex used for validation is '(${NAME})?')`;
const SUBDOMAIN_HINT = `a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character (e.g. 'example.com', regex used for validation is '${SUBDOMAIN}')`;
const EMPTY = 'must be non-empty';
const maxLength = (length: number): string => `must be no more than ${length} bytes`;

/** What is wrong with a label key, in the words of Kubernetes. */
function labelKeyErrors(key: string): string[] {
  const parts = key.split('/');
  if (parts.length > 2)
    return [
      `a valid label key ${NAME_HINT} with an optional DNS subdomain prefix and '/' (e.g. 'example.com/MyName')`,
    ];
  const errors: string[] = [];
  const name = parts.at(-1) ?? '';
  if (parts.length === 2) {
    const prefix = parts[0] ?? '';
    if (prefix === '') errors.push(`prefix part ${EMPTY}`);
    else {
      if (byteLength(prefix) > 253) errors.push(`prefix part ${maxLength(253)}`);
      if (!SUBDOMAIN_PATTERN.test(prefix)) errors.push(`prefix part ${SUBDOMAIN_HINT}`);
    }
  }
  if (name === '') errors.push(`name part ${EMPTY}`);
  else if (byteLength(name) > 63) errors.push(`name part ${maxLength(63)}`);
  if (!NAME_PATTERN.test(name)) errors.push(`name part ${NAME_HINT}`);
  return errors;
}

function labelValueErrors(value: string): string[] {
  const errors: string[] = [];
  if (byteLength(value) > 63) errors.push(maxLength(63));
  if (value !== '' && !NAME_PATTERN.test(value)) errors.push(VALUE_HINT);
  return errors;
}
