import { ArgoError } from '../errors.ts';
import { jsonProblem } from '../repo/json-text.ts';

/** The error of Go's `json.Unmarshal` for a text that `JSON.parse` rejected with `cause`. */
export function jsonError(text: string, cause: unknown): ArgoError {
  const problem = jsonProblem(text).replace(/^(?:unexpected )?EOF$/, 'unexpected end of JSON input');
  return new ArgoError('INVALID_ARGUMENT', problem, { cause });
}

/** The error of Go for a JSON value that does not fit; `target` is for example `value of type string`. */
export function jsonTypeError(value: unknown, target: string): ArgoError {
  const type = Array.isArray(value) ? 'array' : typeof value === 'boolean' ? 'bool' : typeof value;
  return new ArgoError('INVALID_ARGUMENT', `json: cannot unmarshal ${type} into Go ${target}`);
}
