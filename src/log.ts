/** Structured logging in the text and JSON formats of Argo CD (those of Go's logrus). */
import { stringifyJson } from './json/index.ts';

/** Severity of a log line, from most to least severe. */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/** Extra data of a log line. Never put secrets here. */
export type LogFields = Record<string, unknown>;

/** Receives log lines. Any object with these methods will do. */
export interface Logger {
  /** Something failed. */
  error(message: string, fields?: LogFields): void;
  /** Something works in another way than intended, or soon will not work. */
  warn(message: string, fields?: LogFields): void;
  /** Something happened as intended. */
  info(message: string, fields?: LogFields): void;
  /** Details for finding out why something happens. */
  debug(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line. */
  with(fields: LogFields): Logger;
}

/** Options of {@link createLogger}. */
export interface LoggerOptions {
  /** Least severe level that is written; `info` by default. */
  level?: LogLevel;
  /** `key=value` pairs, or one JSON object per line; `text` by default. */
  format?: 'text' | 'json';
  /** Receives each formatted line without the line break; standard error by default. */
  write?: (line: string) => void;
}

const LEVELS: LogLevel[] = ['error', 'warn', 'info', 'debug'];

/** A logger that drops everything. */
export const silentLogger: Logger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  with: () => silentLogger,
};

/** Creates a logger that writes one line per message. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const { level = 'info', format = 'text' } = options;
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const formatLine = format === 'json' ? jsonLine : textLine;
  const enabled = LEVELS.slice(0, LEVELS.indexOf(level) + 1);

  const withFields = (base: LogFields): Logger => {
    const at =
      (lineLevel: LogLevel) =>
      (message: string, fields: LogFields = {}): void => {
        if (enabled.includes(lineLevel)) write(formatLine(lineLevel, message, { ...base, ...fields }));
      };
    return {
      error: at('error'),
      warn: at('warn'),
      info: at('info'),
      debug: at('debug'),
      with: (fields) => withFields({ ...base, ...fields }),
    };
  };
  return withFields({});
}

/** Names the original uses for the levels. */
const levelName = (level: LogLevel): string => (level === 'warn' ? 'warning' : level);
/** Time with whole seconds, as Go prints it. */
const now = (): string => `${new Date().toISOString().slice(0, 19)}Z`;

const fieldValue = (value: unknown): unknown => (value instanceof Error ? value.message : value);

function jsonLine(level: LogLevel, message: string, fields: LogFields): string {
  const line: LogFields = { level: levelName(level), msg: message, time: now() };
  for (const [key, value] of Object.entries(fields)) {
    // Like logrus, keep a field that has the name of a standard one under another name.
    line[Object.hasOwn(line, key) ? `fields.${key}` : key] = fieldValue(value);
  }
  return stringifyJson(line);
}

function textLine(level: LogLevel, message: string, fields: LogFields): string {
  const parts = [`time=${quoteText(now())}`, `level=${levelName(level)}`, `msg=${quoteText(message)}`];
  for (const key of Object.keys(fields).sort()) {
    const value = fieldValue(fields[key]);
    parts.push(`${key}=${quoteText(typeof value === 'object' ? stringifyJson(value) : String(value))}`);
  }
  return parts.join(' ');
}

/** Quotes a text that is not one plain word, which also keeps line breaks in user data out of the log. */
const quoteText = (text: string): string =>
  /^[A-Za-z0-9\-._/@^+]*$/.test(text) ? text : JSON.stringify(text);
