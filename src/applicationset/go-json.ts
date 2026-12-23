/** Reads JSON of others with the errors that Go gives. */
import { ArgoError } from '../errors.ts';
import { parseJson } from '../json/index.ts';
import { jsonProblem } from '../repo/json-text.ts';

/**
 * Parses JSON. Throws INVALID_ARGUMENT with the message of Go.
 *
 * @param isStream The original decodes the text as a stream, which has other errors at its end.
 */
export function parseGoJson(text: string, isStream = false): unknown {
  try {
    return parseJson(text);
  } catch (error) {
    const problem = jsonProblem(text);
    const isAtEnd = /^(?:unexpected )?EOF$/.test(problem);
    const message = isAtEnd && !isStream ? 'unexpected end of JSON input' : problem;
    throw new ArgoError('INVALID_ARGUMENT', message, { cause: error });
  }
}
