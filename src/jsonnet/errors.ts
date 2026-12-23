/** The errors of the Jsonnet interpreter and their text form. */
import { ArgoError } from '../errors.ts';
import { type Location, Span, type TraceElement } from './source.ts';

/** What stopped the evaluation. */
export type JsonnetErrorKind =
  /** The program does not parse, or uses an unknown variable, `self` outside an object and so on. */
  | 'static'
  /** The program failed while it was running. */
  | 'runtime'
  /** The program was stopped because it exceeded a step, time or memory budget. */
  | 'budget';

/** One level of a stack trace, innermost first. */
export interface JsonnetStackFrame {
  /** `file:line:column` with an optional end, or a phrase such as `During evaluation`. */
  readonly location: string;
  /** The code the location belongs to, for example `function <f>`. May be empty. */
  readonly context: string;
}

/** Controls how {@link JsonnetError.format} renders an error. */
export interface ErrorFormat {
  /** Print the source lines below every location. Default false. */
  readonly pretty?: boolean;
  /** Number of stack frames to print before the middle ones are left out; 0 prints all. Default 20. */
  readonly maxTrace?: number;
}

/**
 * A failed evaluation, with code `JSONNET_FAILED`. The message is the text go-jsonnet reports, including the
 * stack trace.
 */
export class JsonnetError extends ArgoError {
  readonly kind: JsonnetErrorKind;
  /** The error without location and stack trace, for example `Field does not exist: x`. */
  readonly reason: string;
  private readonly location: Span | undefined;
  private readonly trace: readonly TraceElement[];

  constructor(
    kind: JsonnetErrorKind,
    reason: string,
    details: { location?: Span | undefined; trace?: readonly TraceElement[]; cause?: unknown } = {},
  ) {
    const trace = details.trace ?? [];
    const text = render(kind, reason, details.location, trace, {});
    super('JSONNET_FAILED', text, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'JsonnetError';
    this.kind = kind;
    this.reason = reason;
    this.location = details.location;
    this.trace = trace;
  }

  /** The stack trace, innermost frame first. Empty for static errors. */
  get frames(): JsonnetStackFrame[] {
    return this.trace
      .map((element) => ({ location: String(element.loc), context: element.context ?? '' }))
      .reverse();
  }

  /** The error the way go-jsonnet's error formatter prints it. */
  format(options: ErrorFormat = {}): string {
    return render(this.kind, this.reason, this.location, this.trace, options);
  }

  /** The first line of a static error, without the source excerpt. Used when an import fails. */
  get summary(): string {
    return summarize(this.kind, this.reason, this.location);
  }
}

function summarize(kind: JsonnetErrorKind, reason: string, location: Span | undefined): string {
  if (kind === 'static') return `${location ?? ''} ${reason}`;
  return `RUNTIME ERROR: ${reason}`;
}

function sourceExcerpt(location: Location | undefined): string {
  return location instanceof Span ? `\n${location.lines()}\n\n` : '\n';
}

function render(
  kind: JsonnetErrorKind,
  reason: string,
  location: Span | undefined,
  trace: readonly TraceElement[],
  { pretty = false, maxTrace = 20 }: ErrorFormat,
): string {
  let text = `${summarize(kind, reason, location)}\n`;
  if (kind === 'static') return text + sourceExcerpt(location);
  const above = Math.floor(maxTrace / 2);
  const below = maxTrace - above;
  const count = trace.length;
  const separator = pretty ? `${'-'.repeat(49)}\n` : '';
  for (let i = 0; i < count; i++) {
    text += separator;
    if (maxTrace > 0 && i >= above && i < count - below) {
      text += pretty ? `\t... (skipped ${count - above - below} frames)\n` : '\t...\n';
      i = count - below - 1;
      continue;
    }
    const element = trace[count - 1 - i]!;
    text += `\t${element.loc}\t${element.context ?? ''}\n`;
    if (pretty) text += sourceExcerpt(element.loc);
  }
  return text;
}
