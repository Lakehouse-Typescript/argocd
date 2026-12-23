/** Reads the logs of containers and puts those of several containers in order. */
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { ArgoError, errorMessage } from '../../errors.ts';
import { trimSpace } from '../../gotemplate/text.ts';
import { Location, parseTime } from '../../gotemplate/time.ts';
import { type Timestamp, timeText } from '../../rpc/time.ts';
import { Flag } from './flag.ts';

/** One line of a log. */
export interface LogLine {
  readonly content: string;
  readonly podName: string;
  readonly time: Timestamp;
  /** The time with all its digits. */
  readonly timeText: string;
}

/** What Go has when there is no time. */
const NO_TIME = { seconds: -62_135_596_800, nanos: 0 };
const ZERO_TIME = '0001-01-01T00:00:00Z';

/** A line that is no part of a log and comes before all others. */
export const lineWithoutTime = (content: string): LogLine => ({
  content,
  podName: '',
  time: NO_TIME,
  timeText: ZERO_TIME,
});

/** RFC 3339 with up to nine digits after the seconds. */
const RFC3339_NANO = '2006-01-02T15:04:05.999999999Z07:00';
const UTC_TIME = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/;

/** Reads a time and writes it as Go does. Throws INVALID_ARGUMENT with Go's message. */
export function parseLogTime(text: string): { time: Timestamp; timeText: string } {
  const [, dateAndTime = '', fraction = ''] = UTC_TIME.exec(text) ?? [];
  const seconds = Date.parse(`${dateAndTime}Z`) / 1000;
  // `Date` turns 31 February into March; Go rejects it.
  if (!Number.isNaN(seconds) && new Date(seconds * 1000).toISOString().startsWith(dateAndTime)) {
    const digits = fraction.replace(/0+$/, '');
    const time = { seconds, nanos: Number(fraction.padEnd(9, '0')) };
    return { time, timeText: `${dateAndTime}${digits && `.${digits}`}Z` };
  }
  try {
    const time = parseTime(RFC3339_NANO, text, Location.utc);
    return {
      time: { seconds: Number(time.unix), nanos: time.nanosecond },
      timeText: time.format(RFC3339_NANO),
    };
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', errorMessage(error), { cause: error });
  }
}

/** True when `a` is later than `b`. */
export const isAfter = (a: Timestamp, b: Timestamp): boolean =>
  a.seconds === b.seconds ? a.nanos > b.nanos : a.seconds > b.seconds;

/** The form in which messages have a time. */
export const messageTime = (time: Timestamp): string => timeText(time) ?? ZERO_TIME;

/** Longer lines are sent in parts, so that nobody can fill the memory with a line that never ends. */
const MAX_LINE = 1024 * 1024;

/** Reads a log whose lines start with their time. */
export async function* readLogLines(
  podName: string,
  stream: Readable,
  maxLength = MAX_LINE,
): AsyncGenerator<LogLine, void, undefined> {
  const decoder = new StringDecoder('utf8');
  /** The time of a line that was sent in part. */
  let started: Pick<LogLine, 'time' | 'timeText'> | undefined;
  let rest = '';
  function* linesOf(text: string, isWhole: boolean): Generator<LogLine> {
    // The other end of the line may still come, and its spaces belong to the content.
    const line = isWhole ? trimSpace(text) : text;
    const space = started === undefined ? line.indexOf(' ') : -1;
    const time = started ?? parseLogTime(space === -1 ? line : line.slice(0, space));
    const content = started === undefined && space === -1 ? '' : line.slice(space + 1);
    // Progress bars return to the start of the line.
    for (const part of content.split('\r')) yield { content: part, podName, ...time };
    started = isWhole ? undefined : time;
  }
  for await (const chunk of stream) {
    const lines = (rest + decoder.write(chunk as Buffer)).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) yield* linesOf(line, true);
    if (rest.length <= maxLength) continue;
    yield* linesOf(rest, false);
    rest = '';
  }
  rest += decoder.end();
  if (rest !== '') yield* linesOf(rest, true);
}

/** How much text of one log may wait for the others before it is read further. */
const MAX_WAITING = 4 * 1024 * 1024;
/** What a line needs beside its text. */
const LINE_OVERHEAD = 200;

const weightOf = ({ content }: LogLine): number => content.length + LINE_OVERHEAD;

/** Lines of one log that wait for those of the others. */
class Waiting {
  readonly #lines: LogLine[] = [];
  #position = 0;
  #weight = 0;
  isDone = false;
  failure: { error: unknown } | undefined;
  readonly #hasRoom = new Flag();

  get first(): LogLine | undefined {
    return this.#lines[this.#position];
  }

  /** Reads all lines, but waits when there are too many already. */
  async fill(log: AsyncIterable<LogLine>, onChange: () => void): Promise<void> {
    try {
      for await (const line of log) {
        this.#lines.push(line);
        this.#weight += weightOf(line);
        onChange();
        while (this.#weight >= MAX_WAITING && !this.isDone) await this.#hasRoom.wait();
        if (this.isDone) return;
      }
    } catch (error) {
      this.failure = { error };
    } finally {
      this.isDone = true;
      onChange();
    }
  }

  take(): LogLine | undefined {
    const line = this.first;
    if (line === undefined) return undefined;
    this.#weight -= weightOf(line);
    this.#position++;
    if (this.#position === 1024) {
      this.#lines.splice(0, this.#position);
      this.#position = 0;
    }
    this.#hasRoom.raise();
    return line;
  }

  /** Ends the reading. */
  close(): void {
    this.isDone = true;
    this.#hasRoom.raise();
  }
}

/**
 * Merges logs by the time of their lines. A log that has nothing to say does not hold up the others for longer than
 * `delay` milliseconds, so lines that come later than that can be out of order.
 */
export async function* mergeLogs(
  logs: readonly AsyncIterable<LogLine>[],
  delay = 100,
): AsyncGenerator<LogLine, void, undefined> {
  const changed = new Flag();
  const waiting = logs.map((log) => {
    const queue = new Waiting();
    void queue.fill(log, () => changed.raise());
    return queue;
  });
  /** Since when there are lines that could not be sent. */
  let heldSince: number | undefined;
  try {
    while (true) {
      const isLate = heldSince !== undefined && performance.now() - heldSince >= delay;
      let line = oldestOf(waiting, isLate)?.take();
      if (line !== undefined) heldSince = undefined;
      for (; line !== undefined; line = oldestOf(waiting, isLate)?.take()) yield line;
      const isHolding = waiting.some(({ first }) => first !== undefined);
      if (!isHolding && waiting.every(({ isDone }) => isDone)) return;
      const now = performance.now();
      heldSince = isHolding ? (heldSince ?? now) : undefined;
      const timer =
        heldSince === undefined ? undefined : setTimeout(() => changed.raise(), heldSince + delay - now + 1);
      await changed.wait();
      clearTimeout(timer);
    }
  } finally {
    for (const queue of waiting) queue.close();
  }
}

/**
 * The log with the oldest line, or undefined if a log without lines may still have an older one. Throws the error of a
 * log that has nothing else left.
 */
function oldestOf(waiting: readonly Waiting[], isLate: boolean): Waiting | undefined {
  let oldest: Waiting | undefined;
  let oldestLine: LogLine | undefined;
  for (const queue of waiting) {
    const { first, failure } = queue;
    if (first === undefined) {
      if (failure !== undefined) throw failure.error;
      if (queue.isDone || isLate) continue;
      return undefined;
    }
    if (oldestLine !== undefined && !isAfter(oldestLine.time, first.time)) continue;
    oldest = queue;
    oldestLine = first;
  }
  return oldest;
}
