/** Defaults of flags that come from the environment. */
import type { Environment } from '../env.ts';
import { errorMessage } from '../errors.ts';
import { splitWords } from '../shell-words.ts';
import { FatalError } from './exit.ts';
import { parseNumber } from './numbers.ts';
import { readCsv } from './parser/csv.ts';

/** Values for flags that the command line does not set: from `ARGOCD_OPTS`, or from variables of their own. */
export class Defaults {
  readonly env: Environment;
  readonly #options: ReadonlyMap<string, string>;

  /** Throws when `ARGOCD_OPTS` is not a list of flags. */
  constructor(env: Environment) {
    this.env = env;
    this.#options = parseOptions(words(env['ARGOCD_OPTS'] ?? ''));
  }

  /** The flag in `ARGOCD_OPTS`, else the fallback. */
  text(name: string, fallback = ''): string {
    return this.#options.get(name) ?? fallback;
  }

  bool(name: string): boolean {
    return this.text(name) === 'true';
  }

  int(name: string): number {
    const text = this.#options.get(name);
    if (text === undefined) return 0;
    try {
      return parseNumber(text);
    } catch (error) {
      throw new FatalError(errorMessage(error));
    }
  }

  textList(name: string): string[] {
    try {
      return readCsv(this.text(name));
    } catch (error) {
      throw new FatalError(errorMessage(error));
    }
  }

  /** A variable of the environment, else the fallback. */
  variable(name: string, fallback = ''): string {
    return this.env[name] || fallback;
  }
}

function words(text: string): string[] {
  try {
    return splitWords(text);
  } catch (error) {
    throw new FatalError(errorMessage(error));
  }
}

/** Reads `--name value --other=value --switch`. */
function parseOptions(words: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  let name: string | undefined;
  for (const word of words) {
    if (word.startsWith('--')) {
      if (name !== undefined) options.set(name, 'true');
      name = word.slice(2);
    } else if (name !== undefined) {
      options.set(name, word);
      name = undefined;
    } else throw new FatalError(`ARGOCD_OPTS invalid at '${word}'`);
  }
  if (name !== undefined) options.set(name, 'true');
  for (const [key, value] of [...options]) {
    const at = key.indexOf('=');
    if (at >= 0 && value === 'true' && !options.has(key.slice(0, at)))
      options.set(key.slice(0, at), key.slice(at + 1));
  }
  return options;
}
