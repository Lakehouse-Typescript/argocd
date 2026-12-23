/** Rules for the names and values of labels, with the error messages of Kubernetes. */
import { byteLength } from '../gotemplate/text.ts';

const NAME = '([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]';
const SUBDOMAIN = '[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*';
const NAME_PATTERN = new RegExp(`^${NAME}$`);
const SUBDOMAIN_PATTERN = new RegExp(`^${SUBDOMAIN}$`);
const NAME_HINT = `must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '${NAME}')`;
const VALUE_HINT = `a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyValue',  or 'my_value',  or '12345', regex used for validation is '(${NAME})?')`;
const SUBDOMAIN_HINT = `a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character (e.g. 'example.com', regex used for validation is '${SUBDOMAIN}')`;
const EMPTY = 'must be non-empty';
const maxLength = (length: number): string => `must be no more than ${length} bytes`;

/** What is wrong with the key of a label or an annotation, `name` or `prefix.example.com/name`. */
export function labelKeyErrors(key: string): string[] {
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

/** What is wrong with the value of a label. The empty one is valid. */
export function labelValueErrors(value: string): string[] {
  const errors: string[] = [];
  if (byteLength(value) > 63) errors.push(maxLength(63));
  if (value !== '' && !NAME_PATTERN.test(value)) errors.push(VALUE_HINT);
  return errors;
}

/** True for a valid label or annotation key: `name` or `prefix.example.com/name`. */
export const isLabelKey = (key: string): boolean => labelKeyErrors(key).length === 0;

/** True for a valid label value; the empty one is valid too. */
export const isLabelValue = (value: string): boolean => labelValueErrors(value).length === 0;
