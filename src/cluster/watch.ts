/** Watch streams of the API server, single ones and ones that reconnect. */
import type { Readable } from 'node:stream';
import { sleep, throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { getString, isObject, type JsonObject, parseJson } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { errorFromStatus, isExpired, KubernetesApiError } from './api-error.ts';

/** A change of an object. Bookmarks only tell how far the watch got, in `metadata.resourceVersion`. */
export interface WatchEvent {
  type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK';
  object: KubernetesObject;
}

const EVENT_TYPES: readonly string[] = ['ADDED', 'MODIFIED', 'DELETED', 'BOOKMARK'];
const NEWLINE = 10;

/** Reads the events of a watch response. Throws the error the server reports in the stream, if any. */
export async function* readWatchEvents(body: Readable): AsyncGenerator<WatchEvent, void, undefined> {
  for await (const line of readLines(body)) {
    const event = parseLine(line);
    const type = getString(event, 'type');
    const object = event.object;
    if (type === 'ERROR') throw errorFromStatus(isObject(object) ? object : {});
    if (!EVENT_TYPES.includes(type) || !isObject(object))
      throw new ArgoError(
        'KUBERNETES_API',
        `unable to decode an event from the watch stream: got invalid watch event type: ${type}`,
      );
    yield { type: type as WatchEvent['type'], object };
  }
}

function parseLine(line: string): JsonObject {
  try {
    const event = parseJson(line);
    if (isObject(event)) return event;
  } catch (error) {
    throw new ArgoError(
      'KUBERNETES_API',
      `unable to decode an event from the watch stream: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  throw new ArgoError('KUBERNETES_API', 'unable to decode an event from the watch stream: not an object');
}

/** Splits a stream into its non-empty lines. A last line without a line break was cut off and is dropped. */
async function* readLines(body: Readable): AsyncGenerator<string, void, undefined> {
  let pending: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      pending.push(chunk.subarray(start, end));
      const line = Buffer.concat(pending).toString('utf8');
      pending = [];
      start = end + 1;
      if (line !== '') yield line;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
}

/** Shortest time between two connections of a reconnecting watch. */
const MIN_RESTART_DELAY = 1000;

/**
 * Watches from a resource version on and reconnects whenever the connection ends. Bookmarks are not passed on. Ends
 * only with an error: when the server no longer has the changes since the last seen version (see `isExpired`), when it
 * refuses the watch (401 and 403), or when the signal is aborted.
 *
 * @param connect Opens one watch that starts at the given resource version.
 */
export async function* watchForever(
  connect: (resourceVersion: string, signal: AbortSignal) => AsyncIterable<WatchEvent>,
  resourceVersion: string,
  signal: AbortSignal,
): AsyncGenerator<WatchEvent, void, undefined> {
  if (resourceVersion === '' || resourceVersion === '0')
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `initial RV "${resourceVersion}" is not supported due to issues with underlying WATCH`,
    );
  let current = resourceVersion;
  while (true) {
    const started = performance.now();
    let delay = 0;
    try {
      for await (const event of connect(current, signal)) {
        const next = getString(event.object, 'metadata', 'resourceVersion');
        if (next === '')
          throw new ArgoError('INTERNAL', "retryWatcher: object doesn't support resourceVersion");
        if (event.type !== 'BOOKMARK') yield event;
        current = next;
      }
    } catch (error) {
      if (isFinal(error)) throw error;
      if (error instanceof KubernetesApiError) delay = error.retryAfterSeconds * 1000;
    }
    throwIfAborted(signal);
    const pause = Math.max(delay, MIN_RESTART_DELAY - (performance.now() - started));
    if (pause > 0) await sleep(pause, signal);
  }
}

/** Every other failure may go away, so the watch goes on. */
const isFinal = (error: unknown): boolean =>
  isExpired(error) || isArgoError(error, 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'ABORTED', 'INTERNAL');
