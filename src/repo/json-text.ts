/** Reads JSON that users wrote. */
import { ArgoError } from '../errors.ts';
import { parseJson as explainJson } from '../jq/json.ts';
import { parseJson } from '../json/index.ts';

/** Parses JSON; errors have the text that Go gives them. */
export function parseUserJson(text: string): unknown {
  try {
    return parseJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const problem = jsonProblem(text).replace(/^(unexpected )?EOF$/, 'unexpected end of JSON input');
    throw new ArgoError('INVALID_ARGUMENT', problem, { cause: error });
  }
}

/** What Go says about a text that is not JSON when it reads a stream. */
export function jsonProblem(text: string): string {
  const result = explainJson(text, { step() {}, allocate() {} });
  return 'message' in result ? result.message : 'invalid JSON';
}
