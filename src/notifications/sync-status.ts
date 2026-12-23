/** Whether the sync status of an application belongs to its last operation. */
import type { Application } from '../api/types.ts';
import { GoTime, LAYOUTS } from '../expr/index.ts';
import { getPath, isObject } from '../json/index.ts';
import type { Logger } from '../log.ts';

const COMPLETED: ReadonlySet<unknown> = new Set(['Failed', 'Error', 'Succeeded']);

/**
 * False when an operation has ended and Argo CD has not compared the application since then. A notification would show
 * the status from before the operation.
 */
export function isSyncStatusRefreshed({ status }: Application, logger: Logger): boolean {
  const operation = getPath(status, 'operationState');
  if (!isObject(operation) || !COMPLETED.has(operation['phase'])) return true;
  const { finishedAt } = operation;
  if (typeof finishedAt !== 'string') return false;
  const finished = parseTime(finishedAt);
  if (!finished) {
    logger.warn(`Failed to parse FinishedAt '${finishedAt}'`);
    return false;
  }
  return [getPath(status, 'reconciledAt'), getPath(status, 'observedAt')].some((time) => {
    const compared = typeof time === 'string' ? parseTime(time) : undefined;
    return compared !== undefined && !finished.After(compared);
  });
}

function parseTime(text: string): GoTime | undefined {
  try {
    return GoTime.parse(LAYOUTS.RFC3339, text);
  } catch {
    return undefined;
  }
}
