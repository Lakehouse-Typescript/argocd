/** Command line flags with the types, texts and rules of Go's `pflag`. */
import { ArgoError } from '../../errors.ts';
import { numberError, parseInt64, parseUint, quote } from '../../gotemplate/strconv.ts';
import { durationToString, parseDuration } from '../../gotemplate/time.ts';
import { compareStrings, toExactNumber } from '../../json/index.ts';
import { readCsv, writeCsv } from './csv.ts';

/** How the values of a flag are read, kept and shown. */
export interface FlagType<T> {
  /** Name that help texts and `pflag` use, such as `stringSlice`. */
  readonly name: string;
  /** Reads one occurrence of the flag. `previous` is the value of the occurrences before it. */
  read(text: string, previous: T | undefined): T;
  /** The value as text, as in "(default ...)". */
  print(value: T): string;
}

/** What a flag looks like in the help, and how it is used. */
export interface FlagOptions<T> {
  readonly usage: string;
  /** Letter of the short form. */
  readonly short?: string;
  readonly default?: T;
  readonly isHidden?: boolean;
  readonly isRequired?: boolean;
  /** The help does not show the default, because it may be a token from the environment. */
  readonly isSecret?: boolean;
  /** What to use instead. A deprecated flag still works, with a warning, and is hidden. */
  readonly deprecated?: string;
  readonly shortDeprecated?: string;
  /** Text that stands for the flag without a value. */
  readonly noValue?: string;
  /** What the names of files end with that a shell offers as the value. */
  readonly extensions?: readonly string[];
}

/** Definition of a flag. */
export interface Flag<T> extends FlagOptions<T> {
  readonly type: FlagType<T>;
  readonly default: T;
}

/** Definitions of flags by name. */
export type Flags = Readonly<Record<string, Flag<unknown>>>;

/** The value of every flag by name. */
export type FlagValues<F extends Flags> = { [N in keyof F]: F[N] extends Flag<infer T> ? T : never };

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

const TRUE = ['1', 't', 'T', 'TRUE', 'true', 'True'];
const FALSE = ['0', 'f', 'F', 'FALSE', 'false', 'False'];

/** Reads a truth value like `strconv.ParseBool`. */
export function parseBool(text: string): boolean {
  if (TRUE.includes(text)) return true;
  if (FALSE.includes(text)) return false;
  throw invalid(numberError('ParseBool', text, 'syntax'));
}

/** Reads a whole number of 64 bits; larger ones than a `number` can hold are `bigint`. */
function parseInteger(text: string, isSigned: boolean): number | bigint {
  const { value, error } = isSigned ? parseInt64(text, 0) : parseUint(text, 0);
  if (error !== undefined) throw invalid(numberError(isSigned ? 'ParseInt' : 'ParseUint', text, error));
  return toExactNumber(value);
}

const integerType = (name: string, isSigned: boolean): FlagType<number | bigint> => ({
  name,
  read: (text) => parseInteger(text, isSigned),
  print: String,
});

const TEXT: FlagType<string> = { name: 'string', read: (text) => text, print: (value) => value };
const BOOL: FlagType<boolean> = { name: 'bool', read: parseBool, print: String };
const INT64 = integerType('int64', true);
const UINT = integerType('uint', false);
const INT: FlagType<number> = {
  name: 'int',
  read: (text) => Number(parseInteger(text, true)),
  print: String,
};
const DURATION: FlagType<bigint> = { name: 'duration', read: parseDuration, print: durationToString };
const TEXTS: FlagType<string[]> = {
  name: 'stringArray',
  read: (text, previous = []) => [...previous, text],
  print: (values) => `[${writeCsv(values)}]`,
};
const TEXT_LIST: FlagType<string[]> = {
  name: 'stringSlice',
  read: (text, previous = []) => [...previous, ...readCsv(text)],
  print: TEXTS.print,
};
const INT64S: FlagType<(number | bigint)[]> = {
  name: 'int64Slice',
  read: (text, previous = []) => [...previous, ...text.split(',').map((item) => parseInteger(item, true))],
  print: (values) => `[${values.join(',')}]`,
};
const TEXT_MAP: FlagType<ReadonlyMap<string, string>> = {
  name: 'stringToString',
  read: (text, previous = new Map()) => new Map([...previous, ...readPairs(text)]),
  print: (pairs) => `[${writeCsv([...pairs].sort().map((pair) => pair.join('=')))}]`,
};

function readPairs(text: string): [string, string][] {
  const count = text.split('=').length - 1;
  const pairs = count > 1 ? readCsv(text) : [count === 1 ? text.replace(/^"+|"+$/g, '') : text];
  return pairs.map((pair) => {
    const at = pair.indexOf('=');
    if (at < 0) throw invalid(`${pair} must be formatted as key=value`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  });
}

/** A flag whose value is a text. */
export const text = (options: FlagOptions<string>): Flag<string> => ({ default: '', ...options, type: TEXT });
/** A flag that is on or off: `--name`, `--name=false`. */
export const bool = (options: FlagOptions<boolean>): Flag<boolean> => ({
  default: false,
  noValue: 'true',
  ...options,
  type: BOOL,
});
/** A whole number. */
export const int = (options: FlagOptions<number>): Flag<number> => ({ default: 0, ...options, type: INT });
/** A whole number of 64 bits; `bigint` beyond 2^53. */
export const int64 = (options: FlagOptions<number | bigint>): Flag<number | bigint> => ({
  default: 0,
  ...options,
  type: INT64,
});
/** A whole number that is not negative. */
export const uint = (options: FlagOptions<number | bigint>): Flag<number | bigint> => ({
  default: 0,
  ...options,
  type: UINT,
});
/** A duration in nanoseconds: `--name 1m30s`. */
export const duration = (options: FlagOptions<bigint>): Flag<bigint> => ({
  default: 0n,
  ...options,
  type: DURATION,
});
/** Texts, one for every occurrence of the flag. */
export const texts = (options: FlagOptions<string[]>): Flag<string[]> => ({
  default: [],
  ...options,
  type: TEXTS,
});
/** Texts, several for every occurrence of the flag, separated by commas. */
export const textList = (options: FlagOptions<string[]>): Flag<string[]> => ({
  default: [],
  ...options,
  type: TEXT_LIST,
});
/** Whole numbers separated by commas. */
export const int64s = (options: FlagOptions<(number | bigint)[]>): Flag<(number | bigint)[]> => ({
  default: [],
  ...options,
  type: INT64S,
});
/** Pairs `key=value` separated by commas. */
export const textMap = (
  options: FlagOptions<ReadonlyMap<string, string>>,
): Flag<ReadonlyMap<string, string>> => ({ default: new Map(), ...options, type: TEXT_MAP });

/** A flag while a command line is read: its definition, and the value once there is one. */
export class ParsedFlag {
  readonly name: string;
  readonly flag: Flag<unknown>;
  /** True once the command line has set the flag. */
  isSet = false;
  #value: unknown;

  constructor(name: string, flag: Flag<unknown>) {
    this.name = name;
    this.flag = flag;
  }

  get isHidden(): boolean {
    return this.flag.isHidden === true || this.flag.deprecated !== undefined;
  }

  /** The value, or the default one. */
  get value(): unknown {
    return this.isSet ? this.#value : this.flag.default;
  }

  /** Takes over one occurrence of the flag. */
  set(value: string): void {
    try {
      this.#value = this.flag.type.read(value, this.isSet ? this.#value : undefined);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const { short, shortDeprecated } = this.flag;
      const name = short && shortDeprecated === undefined ? `-${short}, --${this.name}` : `--${this.name}`;
      throw invalid(`invalid argument ${quote(value)} for ${quote(name)} flag: ${error.message}`);
    }
    this.isSet = true;
  }
}

/** The flags of one command, and what the command line says about them. */
export class FlagSet {
  readonly #byName = new Map<string, ParsedFlag>();
  readonly #byLetter = new Map<string, ParsedFlag>();
  /** Arguments that are not flags. */
  readonly args: string[] = [];
  /** Warnings about deprecated flags. */
  readonly warnings: string[] = [];

  /** Adds a flag, unless there is one with that name. */
  add(flag: ParsedFlag): void {
    if (this.#byName.has(flag.name)) return;
    this.#byName.set(flag.name, flag);
    const { short } = flag.flag;
    if (short === undefined) return;
    const other = this.#byLetter.get(short);
    if (other !== undefined)
      throw new ArgoError('INTERNAL', `-${short} stands for --${flag.name} and --${other.name}`);
    this.#byLetter.set(short, flag);
  }

  get(name: string): ParsedFlag | undefined {
    return this.#byName.get(name);
  }

  byLetter(letter: string): ParsedFlag | undefined {
    return this.#byLetter.get(letter);
  }

  /** All flags sorted by name. */
  list(): ParsedFlag[] {
    return [...this.#byName.values()].sort((a, b) => compareStrings(a.name, b.name));
  }

  /** The values of a group of definitions that belong to this set. */
  values<F extends Flags>(definitions: F): FlagValues<F> {
    return Object.fromEntries(
      Object.entries(definitions).map(([name, flag]) => {
        const parsed = this.#byName.get(name);
        return [name, parsed === undefined ? flag.default : parsed.value];
      }),
    ) as FlagValues<F>;
  }

  /** Reads a command line. Flags and other arguments may come in any order; `--` ends the flags. */
  parse(args: readonly string[]): void {
    const rest = [...args];
    for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
      if (arg === '--') {
        this.args.push(...rest);
        return;
      }
      if (arg.startsWith('--')) this.#parseLong(arg, rest);
      else if (arg.startsWith('-') && arg.length > 1) this.#parseShort(arg.slice(1), rest);
      else this.args.push(arg);
    }
  }

  #parseLong(arg: string, rest: string[]): void {
    const [, name = '', value] = /^--([^=]*)(?:=(.*))?$/s.exec(arg) ?? [];
    if (name === '' || name.startsWith('-')) throw invalid(`bad flag syntax: ${arg}`);
    const flag = this.#byName.get(name);
    if (flag === undefined) throw name === 'help' ? new HelpRequest() : invalid(`unknown flag: --${name}`);
    const given = value ?? flag.flag.noValue ?? rest.shift();
    if (given === undefined) throw invalid(`flag needs an argument: --${name}`);
    this.#set(flag, given);
  }

  /** Reads `-a`, `-abc`, `-ovalue`, `-o=value` and `-o value`. */
  #parseShort(letters: string, rest: string[]): void {
    for (let left = letters; left !== ''; ) {
      // Quirk of pflag, which is also used in tests of Go.
      if (left.startsWith('test.')) return;
      const letter = left[0] ?? '';
      const flag = this.#byLetter.get(letter);
      if (flag === undefined) {
        if (letter === 'h') throw new HelpRequest();
        throw invalid(`unknown shorthand flag: ${quoteLetter(letter)} in -${left}`);
      }
      let given: string | undefined;
      if (left.length > 2 && left[1] === '=') {
        given = left.slice(2);
        left = '';
      } else if (flag.flag.noValue !== undefined) {
        given = flag.flag.noValue;
        left = left.slice(1);
      } else {
        given = left.length > 1 ? left.slice(1) : rest.shift();
        if (given === undefined) throw invalid(`flag needs an argument: ${quoteLetter(letter)} in -${left}`);
        left = '';
      }
      const { shortDeprecated } = flag.flag;
      if (shortDeprecated !== undefined)
        this.warnings.push(`Flag shorthand -${letter} has been deprecated, ${shortDeprecated}`);
      this.#set(flag, given);
    }
  }

  #set(flag: ParsedFlag, value: string): void {
    flag.set(value);
    const { deprecated } = flag.flag;
    if (deprecated !== undefined)
      this.warnings.push(`Flag --${flag.name} has been deprecated, ${deprecated}`);
  }
}

const quoteLetter = (letter: string): string => `'${letter === "'" ? "\\'" : quote(letter).slice(1, -1)}'`;

/** Thrown when the command line asks for help. */
export class HelpRequest extends ArgoError {
  constructor() {
    super('INVALID_ARGUMENT', 'pflag: help requested');
  }
}
