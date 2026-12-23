/** Numbers in arguments. */
import { ArgoError } from '../errors.ts';
import { numberError, parseInt64 } from '../gotemplate/strconv.ts';

/** Reads a whole number. Throws the error of Go's `strconv.Atoi`. */
export function parseNumber(text: string): number {
  const { value, error } = parseInt64(text, 10);
  if (error !== undefined) throw new ArgoError('INVALID_ARGUMENT', numberError('Atoi', text, error));
  return Number(value);
}
