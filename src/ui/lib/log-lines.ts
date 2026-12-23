/** Collects the lines of a log. */
import type { LogEntry } from '../../rpc/messages.ts';
import { parseAnsi, type StyledText, stripAnsi } from './ansi.ts';

/** One line of a log. */
export interface LogLine {
  /** Counts from 1 over everything received, also after old lines are dropped. */
  readonly number: number;
  readonly pod: string;
  readonly time: string;
  readonly content: string;
}

/** What the server may be asked for. */
export interface LogRequest {
  readonly container: string;
  /** How many of the last lines to start with. 0 means all. */
  readonly tailLines: number;
  /** Only lines that are younger. 0 means all. */
  readonly sinceSeconds: number;
  /** Text that lines must contain. A leading `!` means that they must not. */
  readonly filter: string;
  readonly isCaseSensitive: boolean;
  /** Shows the container that ran before the last restart. */
  readonly isPrevious: boolean;
}

/** More lines than this are not kept: a page with millions of lines helps nobody and fills the memory. */
export const MAX_LINES = 50_000;

/** An immutable list of lines, cut to {@link MAX_LINES}. */
export interface LogLines {
  readonly lines: readonly LogLine[];
  readonly dropped: number;
}

export const NO_LINES: LogLines = { lines: [], dropped: 0 };

/** Adds the entries that arrived since the last call. */
export function addEntries(current: LogLines, entries: readonly LogEntry[]): LogLines {
  let number = current.dropped + current.lines.length;
  const added = entries.flatMap(({ content, podName, timeStampStr, last }) =>
    // The entry that ends a log has no text.
    last ? [] : [{ number: ++number, pod: podName, time: timeStampStr, content }],
  );
  if (added.length === 0) return current;
  const lines = [...current.lines, ...added];
  const excess = Math.max(0, lines.length - MAX_LINES);
  return { lines: excess > 0 ? lines.slice(excess) : lines, dropped: current.dropped + excess };
}

/** The query for a request of logs, without what says whose logs they are. */
export function logQuery(request: LogRequest, follow: boolean): Record<string, string | undefined> {
  return {
    container: request.container,
    follow: String(follow),
    tailLines: request.tailLines > 0 ? String(request.tailLines) : undefined,
    // The server wants this one always.
    sinceSeconds: String(request.sinceSeconds),
    filter: request.filter || undefined,
    matchCase: request.isCaseSensitive ? 'true' : undefined,
    previous: request.isPrevious ? 'true' : undefined,
  };
}

/** A part of a line, and whether it is a hit of the search on the page. */
export interface LogPart extends StyledText {
  readonly isHit: boolean;
}

/** The parts of a line with the hits of a search marked. */
export function markHits(content: string, search: string): LogPart[] {
  const parts = parseAnsi(content);
  if (search === '') return parts.map((part) => ({ ...part, isHit: false }));
  // Colours may change inside a hit, so hits are looked up in the text without them.
  const text = parts.map((part) => part.text).join('');
  const hits = hitsIn(text, search);
  const result: LogPart[] = [];
  let offset = 0;
  for (const { text: piece, style } of parts) {
    const end = offset + piece.length;
    let start = offset;
    for (const [from, to] of hits) {
      if (to <= start || from >= end) continue;
      if (from > start) result.push({ text: text.slice(start, from), style, isHit: false });
      const stop = Math.min(to, end);
      result.push({ text: text.slice(Math.max(from, start), stop), style, isHit: true });
      start = stop;
    }
    if (start < end) result.push({ text: text.slice(start, end), style, isHit: false });
    offset = end;
  }
  return result;
}

function hitsIn(text: string, search: string): [number, number][] {
  const hits: [number, number][] = [];
  const haystack = text.toLowerCase();
  const needle = search.toLowerCase();
  // Lower case may change the length of a few letters; then only the first hit would be right.
  if (haystack.length !== text.length) return [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length))
    hits.push([at, at + needle.length]);
  return hits;
}

/** The numbers of the lines that contain a text, in any case. */
export function findLines({ lines }: LogLines, search: string): number[] {
  if (search === '') return [];
  const needle = search.toLowerCase();
  return lines.flatMap((line, index) =>
    stripAnsi(line.content).toLowerCase().includes(needle) ? [index] : [],
  );
}

const SERIOUS = /\b(?:error|fatal|panic|exception|critical)\b/i;
const WARNING = /\bwarn(?:ing)?\b/i;

/** Guesses how serious a line is, to draw a mark next to it. */
export function severityOfLine(content: string): 'error' | 'warning' | undefined {
  const start = stripAnsi(content.slice(0, 200));
  if (SERIOUS.test(start)) return 'error';
  return WARNING.test(start) ? 'warning' : undefined;
}
