/** The log of the command line programs, which goes to standard error in the formats of Go's `logrus`. */

import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { RFC3339 } from '../gotemplate/time.ts';
import { stringifyJson } from '../json/index.ts';
import type { LogFields, Logger } from '../log.ts';
import { FatalError } from './exit.ts';
import { localTime } from './time.ts';

/** Severity of a log line, from most to least severe. */
export type Severity = (typeof SEVERITIES)[number];

const SEVERITIES = ['panic', 'fatal', 'error', 'warning', 'info', 'debug', 'trace'] as const;

/** How and where a {@link CliLog} writes. */
export interface CliLogOptions {
  readonly write: (line: string) => void;
  readonly env: Environment;
  /** True when a person reads the lines: the text format then has colors. */
  readonly isTerminal: boolean;
}

/** A log that also knows fatal errors. Its format and level change when the flags are known. */
export class CliLog implements Logger {
  readonly #options: CliLogOptions;
  readonly #fields: LogFields;
  readonly #state: { format: 'json' | 'text'; severity: number; readonly start: number };

  constructor(options: CliLogOptions, parent?: CliLog, fields: LogFields = {}) {
    this.#options = options;
    this.#fields = fields;
    this.#state = (parent === undefined ? undefined : parent.#state) ?? {
      format: 'text',
      severity: SEVERITIES.indexOf('info'),
      start: Date.now(),
    };
  }

  /** Sets the format: `text`, or `json`, which is also used for an empty name. Throws for others. */
  setFormat(name: string): void {
    const format = name.toLowerCase() || 'json';
    if (format !== 'json' && format !== 'text') throw new FatalError(`Unknown log format '${name}'`);
    this.#state.format = format;
  }

  /** Sets the least severe level that is written. Throws for an unknown one. */
  setLevel(name: string): void {
    const lower = (name || 'info').toLowerCase();
    const severity = SEVERITIES.findIndex((other) => other === (lower === 'warn' ? 'warning' : lower));
    if (severity < 0) throw new ArgoError('INVALID_ARGUMENT', `not a valid logrus Level: ${quote(name)}`);
    this.#state.severity = severity;
  }

  fatal(message: string): void {
    this.#write('fatal', message);
  }

  error(message: string, fields?: LogFields): void {
    this.#write('error', message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.#write('warning', message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.#write('info', message, fields);
  }

  debug(message: string, fields?: LogFields): void {
    this.#write('debug', message, fields);
  }

  with(fields: LogFields): CliLog {
    return new CliLog(this.#options, this, { ...this.#fields, ...fields });
  }

  #write(severity: Severity, message: string, fields: LogFields = {}): void {
    if (SEVERITIES.indexOf(severity) > this.#state.severity) return;
    const all = Object.entries({ ...this.#fields, ...fields }).map(([key, value]): [string, unknown] => [
      ['level', 'msg', 'time'].includes(key) ? `fields.${key}` : key,
      value instanceof Error ? value.message : value,
    ]);
    all.sort(([a], [b]) => (a < b ? -1 : 1));
    this.#options.write(`${this.#format(severity, message, all)}\n`);
  }

  #format(level: Severity, msg: string, fields: [string, unknown][]): string {
    if (this.#state.format === 'json')
      return stringifyJson({ ...Object.fromEntries(fields), level, msg, time: this.#time() });
    const { env, isTerminal } = this.#options;
    if (isTerminal || env['FORCE_LOG_COLORS'] === '1') return this.#colored(level, msg, fields);
    const all: [string, unknown][] = [['time', this.#time()], ['level', level], ['msg', msg], ...fields];
    return all
      .filter(([key, value]) => key !== 'msg' || value !== '')
      .map(([key, value]) => `${key}=${quoted(value)}`)
      .join(' ');
  }

  #colored(level: Severity, message: string, fields: [string, unknown][]): string {
    const color = (text: string): string => `\x1b[${COLORS[level]}m${text}\x1b[0m`;
    const isTimeWanted = this.#options.env['ARGOCD_LOG_FORMAT_ENABLE_FULL_TIMESTAMP'] === '1';
    const seconds = Math.floor((Date.now() - this.#state.start) / 1000);
    const time = isTimeWanted ? this.#time() : String(seconds).padStart(4, '0');
    const start = `${color(level.slice(0, 4).toUpperCase())}[${time}] ${message.replace(/\n$/, '').padEnd(44)} `;
    return start + fields.map(([key, value]) => ` ${color(key)}=${quoted(value)}`).join('');
  }

  /** Local time, by default with whole seconds. */
  #time(): string {
    const { env } = this.#options;
    return localTime(new Date(), env).format(env['ARGOCD_LOG_FORMAT_TIMESTAMP'] || RFC3339);
  }
}

const COLORS: Readonly<Record<Severity, string>> = {
  panic: '31',
  fatal: '31',
  error: '31',
  warning: '33',
  info: '36',
  debug: '2;36',
  trace: '2;37',
};

/** Quotes a text that is not one plain word, which also keeps line breaks of others out of the log. */
function quoted(value: unknown): string {
  const text = typeof value === 'object' ? stringifyJson(value) : String(value);
  return /^[A-Za-z0-9\-._/@^+]*$/.test(text) ? text : quote(text);
}
