/** Reads the trailers of a commit message that name the commit it was generated from. */
import type { CommitMetadata, RevisionReference } from '../api/types.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { formatAddress, parseAddress } from './mail-address.ts';
import { tryParseUrl } from './url.ts';

const PREFIX = 'Argocd-reference-commit-';

/**
 * Collects the `Argocd-reference-commit-*` trailers. Returns the commit they describe, if any, and the text without
 * them. A trailer with an invalid value is logged and stays in the text.
 */
export function parseCommitReferences(
  text: string,
  logger: Logger = silentLogger,
): { references: RevisionReference[]; body: string } {
  const commit: CommitMetadata = {};
  let body = '';
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (!readTrailer(line, commit, logger)) body += `${line}\n`;
  }
  const isFound = Object.values(commit).some((value) => value !== '');
  return { references: isFound ? [{ commit }] : [], body };
}

function readTrailer(line: string, commit: CommitMetadata, logger: Logger): boolean {
  const separator = line.indexOf(': ');
  if (!line.startsWith(PREFIX) || separator < 0) return false;
  const key = line.slice(PREFIX.length, separator);
  const value = line.slice(separator + 2);
  try {
    switch (key) {
      case 'repourl':
        if (!tryParseUrl(value)) throw new Error('not a valid URL');
        commit.repoUrl = value;
        return true;
      case 'author':
        commit.author = formatAddress(parseAddress(value));
        return true;
      case 'date':
        commit.date = checkedDate(value);
        return true;
      case 'subject':
        commit.subject = value;
        return true;
      case 'body':
        commit.body = jsonString(value);
        return true;
      case 'sha':
        if (!/^[0-9a-f]{5,40}$/.test(value)) {
          throw new Error('must be a lowercase hex string 5-40 characters long');
        }
        commit.sha = value;
        return true;
      default:
        return false;
    }
  } catch (error) {
    const shown = Array.from(value).length > 100 ? `${Array.from(value).slice(0, 97).join('')}...` : value;
    logger.error(`failed to parse ${key} "${shown}" of a commit reference: ${errorMessage(error)}`);
    return false;
  }
}

function jsonString(text: string): string {
  const value: unknown = JSON.parse(text);
  if (value === null) return '';
  if (typeof value !== 'string') throw new Error('not a JSON string');
  return value;
}

/** Checks a date in RFC 3339 format and writes it like Go does: without fractions, and `Z` for UTC. */
function checkedDate(text: string): string {
  const [, date, hour, minuteAndSecond, zone, zoneHour, zoneMinute] =
    /^(\d{4}-\d{2}-\d{2})T(\d{1,2})(:\d{2}:\d{2})(?:[.,]\d+)?(Z|[+-](\d{2}):(\d{2}))$/.exec(text) ?? [];
  const plain = `${date}T${hour?.padStart(2, '0')}${minuteAndSecond}`;
  const time = Date.parse(`${plain}Z`);
  // `Date` moves impossible days such as February 30 to the next month.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 19) !== plain) {
    throw new Error('not in RFC3339 format');
  }
  if (Number(zoneHour ?? 0) > 24 || Number(zoneMinute ?? 0) > 60)
    throw new Error('time zone offset out of range');
  return `${plain}${zone === '+00:00' || zone === '-00:00' ? 'Z' : zone}`;
}
