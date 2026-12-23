/** Sync windows: when a project allows its applications to sync. */
import { createHash } from 'node:crypto';
import type { Application, AppProject, InlineSyncWindow } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { matchGlob } from '../glob/index.ts';
import { byteLength } from '../gotemplate/text.ts';
import { loadLocation, parseDuration, TimeError } from '../gotemplate/time.ts';
import { stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { wrapCause } from '../settings/status-error.ts';
import { type CronSchedule, parseCron } from './cron.ts';

const SECOND = 1_000_000_000n;
const MAX_DESCRIPTION_BYTES = 255;

const invalid = (message: string, cause?: unknown): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', message, { cause });

/** Times and logger of a sync window check. */
export interface WindowCheckOptions {
  /** The moment to check, the current time by default. */
  at?: Date;
  /**
   * The current time. Like the original, windows with a time zone always use the offset the zone has now, also when
   * `at` is on the other side of a daylight saving change.
   */
  now?: Date;
  logger?: Logger;
}

function parseSchedule(window: InlineSyncWindow): CronSchedule {
  const schedule = window.schedule ?? '';
  try {
    return parseCron(schedule);
  } catch (error) {
    throw wrapCause(`cannot parse schedule '${schedule}'`, error);
  }
}

/** The length of a window in nanoseconds. */
function parseWindowDuration(window: InlineSyncWindow): bigint {
  const duration = window.duration ?? '';
  try {
    return parseDuration(duration);
  } catch (error) {
    if (!(error instanceof TimeError)) throw error;
    throw invalid(`cannot parse duration '${duration}': ${error.message}`, error);
  }
}

const zoneWarning = (zone: string): string =>
  `Invalid time zone ${zone} specified. Using UTC as default time zone`;

/** Seconds the time zone of a window is ahead of UTC at the current time. */
function zoneOffset(window: InlineSyncWindow, now: Date, logger: Logger): number {
  const zone = window.timeZone ?? '';
  const location = loadLocation(zone, 'UTC');
  if (location === undefined) logger.warn(zoneWarning(zone));
  return location?.lookup(BigInt(Math.floor(now.getTime() / 1000))).offset ?? 0;
}

/** True when the window is open. Throws INVALID_ARGUMENT for an invalid schedule or duration. */
export function isWindowActive(window: InlineSyncWindow, options: WindowCheckOptions = {}): boolean {
  const { now = new Date(), at = now, logger = silentLogger } = options;
  const schedule = parseSchedule(window);
  const duration = parseWindowDuration(window);
  // The schedule is evaluated in UTC, with the local time of the window's zone in place of the time in UTC.
  const local = BigInt(at.getTime()) * 1_000_000n + BigInt(zoneOffset(window, now, logger)) * SECOND;
  const start = local - duration;
  const startSeconds = start / SECOND - (start % SECOND < 0n ? 1n : 0n);
  // A schedule that never fires, such as 31 February, counts as an open window.
  return BigInt(schedule.next(Number(startSeconds))) * SECOND < local;
}

/** The windows that are open. */
export const activeWindows = (
  windows: readonly InlineSyncWindow[] | undefined,
  options: WindowCheckOptions = {},
): InlineSyncWindow[] => (windows ?? []).filter((window) => isWindowActive(window, options));

/** The `allow` windows that are closed. While one is closed and none is open, nothing may sync. */
export const inactiveAllowWindows = (
  windows: readonly InlineSyncWindow[] | undefined,
  options: WindowCheckOptions = {},
): InlineSyncWindow[] =>
  (windows ?? []).filter((window) => window.kind === 'allow' && !isWindowActive(window, options));

const matchesAny = (patterns: readonly string[], values: readonly string[]): boolean =>
  patterns.some((pattern) => values.some((value) => pattern === '*' || matchGlob(pattern, value)));

function windowMatches(window: InlineSyncWindow, app: Application): boolean {
  const { name = '', server = '', namespace = '' } = app.spec.destination;
  const applications = window.applications ?? [];
  const clusters = window.clusters ?? [];
  const namespaces = window.namespaces ?? [];
  const applicationMatches = matchesAny(applications, [app.metadata.name ?? '']);
  const clusterMatches = matchesAny(
    clusters,
    [name, server].filter((value) => value !== ''),
  );
  const namespaceMatches = matchesAny(namespaces, [namespace]);
  if (!window.andOperator) return applicationMatches || clusterMatches || namespaceMatches;
  if (applications.length + clusters.length + namespaces.length === 0) return false;
  return (
    (applications.length === 0 || applicationMatches) &&
    (clusters.length === 0 || clusterMatches) &&
    (namespaces.length === 0 || namespaceMatches)
  );
}

/** The windows that apply to an application, by its name, destination cluster and namespace. */
export const matchingWindows = (
  windows: readonly InlineSyncWindow[] | undefined,
  app: Application,
): InlineSyncWindow[] => (windows ?? []).filter((window) => windowMatches(window, app));

/** A question to {@link canSync}. */
export interface SyncQuestion {
  /** Whether a user started the sync. */
  isManual: boolean;
  /** When the operation started. Windows with `syncOverrun` let a sync that was allowed to start run to its end. */
  startedAt?: Date | undefined;
  now?: Date;
  logger?: Logger;
}

const every = (windows: readonly InlineSyncWindow[], field: 'manualSync' | 'syncOverrun'): boolean =>
  windows.length > 0 && windows.every((window) => window[field] === true);

/** Whether the windows that apply to an application allow a sync now. Throws INVALID_ARGUMENT for a bad window. */
export function canSync(windows: readonly InlineSyncWindow[] | undefined, question: SyncQuestion): boolean {
  if (windows === undefined || windows.length === 0) return true;
  const { isManual, startedAt, now = new Date(), logger = silentLogger } = question;

  const isAllowed = (at: Date, mayOverrun: boolean): boolean => {
    const options = { at, now, logger };
    const active = activeWindows(windows, options);
    let blocking = active.filter((window) => window.kind === 'deny');
    if (blocking.length === 0) {
      if (active.some((window) => window.kind === 'allow')) return true;
      blocking = inactiveAllowWindows(windows, options);
      if (blocking.length === 0) return true;
    }
    if (isManual && every(blocking, 'manualSync')) return true;
    return (
      mayOverrun && startedAt !== undefined && every(blocking, 'syncOverrun') && isAllowed(startedAt, false)
    );
  };

  try {
    return isAllowed(now, true);
  } catch (error) {
    throw wrapCause('invalid sync windows', error);
  }
}

/**
 * Checks one window and returns it with its time zone filled in: `UTC` when it has none or an unknown one. Throws
 * INVALID_ARGUMENT.
 */
export function validateWindow(window: InlineSyncWindow, logger: Logger = silentLogger): InlineSyncWindow {
  let timeZone = window.timeZone || 'UTC';
  if (loadLocation(timeZone, 'UTC') === undefined) {
    logger.warn(zoneWarning(timeZone));
    timeZone = 'UTC';
  }
  const { kind = '' } = window;
  if (kind !== 'allow' && kind !== 'deny')
    throw invalid(`kind '${kind}' mismatch: can only be allow or deny`);
  parseSchedule(window);
  parseWindowDuration(window);
  if (byteLength(window.description ?? '') > MAX_DESCRIPTION_BYTES)
    throw invalid('description must not exceed 255 characters');
  return { ...window, timeZone };
}

/**
 * Identifies a window by the fields that decide when and to what it applies; a project must not have two windows with
 * the same identity.
 */
export function windowIdentity(window: InlineSyncWindow): string {
  const list = (values: readonly string[] | undefined): readonly string[] => values ?? [];
  return stringifyJson([
    window.kind ?? '',
    window.schedule ?? '',
    window.duration ?? '',
    list(window.applications),
    list(window.namespaces),
    list(window.clusters),
    window.timeZone ?? '',
    window.andOperator ?? false,
  ]);
}

/** A 64-bit number for an identity, which only serves to tell windows apart in an error message. */
export const identityHash = (identity: string): bigint =>
  createHash('sha256').update(identity).digest().readBigUInt64BE();

/** Returns the project with one more window. Throws INVALID_ARGUMENT for an incomplete or invalid one. */
export function addWindow(
  project: AppProject,
  window: InlineSyncWindow,
  logger: Logger = silentLogger,
): AppProject {
  if (!window.kind || !window.schedule || !window.duration) {
    throw invalid(
      'cannot create window: require kind, schedule, duration and one or more of applications, namespaces and clusters',
    );
  }
  const syncWindows = [...(project.spec.syncWindows ?? []), validateWindow(window, logger)];
  return { ...project, spec: { ...project.spec, syncWindows } };
}

/** Returns the project without the window at an index. */
export function deleteWindow(project: AppProject, index: number): AppProject {
  const windows = project.spec.syncWindows ?? [];
  if (windows[index] === undefined) throw invalid(`window with id '${index}' not found`);
  return { ...project, spec: { ...project.spec, syncWindows: windows.toSpliced(index, 1) } };
}

/** The settings of a window that can be changed. Empty values keep what the window has, except for the time zone. */
export type WindowUpdate = Pick<
  InlineSyncWindow,
  'schedule' | 'duration' | 'applications' | 'namespaces' | 'clusters' | 'timeZone' | 'description'
>;

/** Returns a changed window. Without a time zone in `update` the window falls back to UTC. */
export function updateWindow(window: InlineSyncWindow, update: WindowUpdate): InlineSyncWindow {
  const { timeZone, ...rest } = update;
  const changes = Object.entries(rest).filter(([, value]) => (value?.length ?? 0) > 0);
  if (changes.length === 0) {
    throw invalid(
      'cannot update: require one or more of schedule, duration, application, namespace, cluster or description',
    );
  }
  return { ...window, ...Object.fromEntries(changes), timeZone: timeZone || 'UTC' };
}
