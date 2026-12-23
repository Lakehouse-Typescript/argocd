/** Regular expressions of users, with the syntax and the messages of Go. */
import { ArgoError, errorMessage } from '../errors.ts';
import { Budget, DEFAULT_LIMITS } from '../gotemplate/context.ts';
import { Regex } from '../gotemplate/regex.ts';

/** Says whether an expression matches anywhere in a text. */
export type TextTest = (text: string) => boolean;

/** Compiles an expression; it takes time in proportion to the text. Throws EXPRESSION_INVALID when it is malformed. */
export function compileRegexp(pattern: string): TextTest {
  try {
    const regex = new Regex(pattern, new Budget({ ...DEFAULT_LIMITS, maxSteps: Number.POSITIVE_INFINITY }));
    return (text) => regex.test(text);
  } catch (error) {
    throw new ArgoError('EXPRESSION_INVALID', errorMessage(error), { cause: error });
  }
}
