/** Settings from environment variables, read like the original reads them. */

import { formatDuration, parseDuration } from './duration.ts';
import { ArgoError } from './errors.ts';
import { parseFloat64 } from './gotemplate/strconv.ts';
import { type Logger, silentLogger } from './log.ts';

/** The environment that settings are read from. */
export type Environment = Readonly<Record<string, string | undefined>>;

const INT32_MAX = 2 ** 31 - 1;

/** Reads typed values. A value that is not valid or out of range is logged and counts as not set. */
export class EnvironmentReader {
  readonly #env: Environment;
  readonly #logger: Logger;

  constructor(env: Environment = process.env, logger: Logger = silentLogger) {
    this.#env = env;
    this.#logger = logger;
  }

  text(name: string, fallback = ''): string {
    return this.#env[name] || fallback;
  }

  /** Like {@link text}, but a variable that is set to an empty text does not stand for the fallback. */
  textOrEmpty(name: string, fallback: string): string {
    return this.#env[name] ?? fallback;
  }

  /** The parts of a text with commas, or another separator, between them. */
  list(name: string, fallback: readonly string[] = [], separator = ','): readonly string[] {
    const text = this.text(name);
    return text === '' ? fallback : text.split(separator).map((part) => part.trim());
  }

  /** Pairs `key=value` with commas between them. One that is not valid makes all of them count as not set. */
  pairs(name: string): ReadonlyMap<string, string> {
    const text = this.text(name).trim();
    const pairs = new Map<string, string>();
    for (const pair of text === '' ? [] : text.split(',')) {
      const at = pair.indexOf('=');
      const key = pair.slice(0, at).trim();
      // The log must not show the text: values can be credentials.
      if (at < 0) return this.#withoutPairs(`Invalid key-value pair when parsing environment '${name}'`);
      if (pairs.has(key))
        return this.#withoutPairs(`Duplicate key '${key}' when parsing environment '${name}'`);
      pairs.set(key, pair.slice(at + 1).trim());
    }
    return pairs;
  }

  #withoutPairs(problem: string): ReadonlyMap<string, string> {
    this.#logger.warn(`${problem} as a string map`);
    return new Map();
  }

  /** `true` or `false` in any case. */
  boolean(name: string, fallback: boolean): boolean {
    const text = this.text(name);
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    if (text !== '') this.#warnUnparsed(name, text, 'boolean');
    return fallback;
  }

  /** A whole number. */
  integer(name: string, fallback: number, minimum = 0, maximum = INT32_MAX): number {
    return this.#read(name, fallback, [minimum, maximum], 'number', (text) =>
      /^[+-]?\d+$/.test(text) ? Number(text) : undefined,
    );
  }

  number(name: string, fallback: number, minimum = 0, maximum = Number.POSITIVE_INFINITY): number {
    return this.#read(name, fallback, [minimum, maximum], 'number', (text) => {
      const { value, error } = parseFloat64(text);
      return error === undefined && !Number.isNaN(value) ? value : undefined;
    });
  }

  /** Milliseconds from a duration such as `1h30m`, or from a number of days such as `7d`. */
  duration(name: string, fallback: number, minimum = 0, maximum = Number.POSITIVE_INFINITY): number {
    return this.#read(name, fallback, [minimum, maximum], 'duration', (text) => {
      const days = /^(\d+)d$/.exec(text)?.[1];
      if (days !== undefined) return Number(days) * 86_400_000;
      try {
        return parseDuration(text);
      } catch (error) {
        if (error instanceof ArgoError) return undefined;
        throw error;
      }
    });
  }

  #read(
    name: string,
    fallback: number,
    [minimum, maximum]: [number, number],
    type: 'number' | 'duration',
    parse: (text: string) => number | undefined,
  ): number {
    const text = this.text(name);
    if (text === '') return fallback;
    const value = parse(text);
    if (value === undefined) {
      this.#warnUnparsed(name, text, type);
      return fallback;
    }
    if (value >= minimum && value <= maximum) return value;
    const show = (it: number): string => (type === 'duration' ? formatDuration(it) : String(it));
    const problem =
      value < minimum ? `less than minimum ${show(minimum)}` : `greater than maximum ${show(maximum)}`;
    this.#logger.warn(`Value in ${name} is ${show(value)}, which is ${problem} allowed`);
    return fallback;
  }

  #warnUnparsed(name: string, text: string, type: string): void {
    this.#logger.warn(`Could not parse '${text}' as a ${type} from environment ${name}`);
  }
}
