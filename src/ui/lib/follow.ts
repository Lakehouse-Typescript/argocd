/** Keeps a server stream open: opens it again when it ends, and closes it while nobody looks. */
import { isArgoError } from '../../errors.ts';

/** What {@link follow} needs to know about the page. */
export interface PageState {
  /** Resolves at once while the page is visible, else as soon as it is. */
  untilVisible(signal: AbortSignal): Promise<void>;
  /** Aborted when the page has been hidden for a while. Browsers allow only a few connections to one server. */
  hiddenSignal(): AbortSignal;
}

/** Options for {@link follow}. */
export interface FollowOptions<T> {
  /** Opens the stream. Anything that has to be loaded before it, such as a list, is loaded here again. */
  open: (signal: AbortSignal) => AsyncIterable<T>;
  onMessage: (message: T) => void;
  /** Called with the reason when the connection is lost, and with undefined when messages arrive. */
  onFailure?: (failure: unknown) => void;
  signal: AbortSignal;
  page: PageState;
  /** Waits before the next attempt. Replaced in tests. */
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const FIRST_DELAY = 500;
const LONGEST_DELAY = 15_000;

/** Errors that another attempt does not cure. */
const isFinal = (error: unknown): boolean =>
  isArgoError(
    error,
    'UNAUTHENTICATED',
    'PERMISSION_DENIED',
    'NOT_FOUND',
    'INVALID_ARGUMENT',
    'UNIMPLEMENTED',
  );

/** Follows a stream until the signal is aborted. Rejects when the server refuses it for good. */
export async function follow<T>(options: FollowOptions<T>): Promise<void> {
  const { open, onMessage, onFailure, signal, page, sleep = wait } = options;
  let delay = FIRST_DELAY;
  while (!signal.aborted) {
    const hidden = page.hiddenSignal();
    const attempt = AbortSignal.any([signal, hidden]);
    try {
      for await (const message of open(attempt)) {
        if (attempt.aborted) break;
        delay = FIRST_DELAY;
        onFailure?.(undefined);
        onMessage(message);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (!hidden.aborted) {
        if (isFinal(error)) throw error;
        onFailure?.(error);
      }
    }
    if (signal.aborted) return;
    if (hidden.aborted) {
      await page.untilVisible(signal);
      continue;
    }
    await sleep(delay * (0.75 + Math.random() / 2), signal);
    delay = Math.min(delay * 2, LONGEST_DELAY);
  }
}

/**
 * Yields the current state and then every change. The stream of changes is opened first, so that nothing is lost
 * between the two.
 */
export async function* loadAndFollow<T>(
  load: (signal: AbortSignal) => Promise<T>,
  open: (signal: AbortSignal) => AsyncGenerator<T>,
  signal: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  const controller = new AbortController();
  const attempt = AbortSignal.any([signal, controller.signal]);
  const changes = open(attempt);
  const first = changes.next();
  // A failure is reported where the result is awaited, unless loading fails before.
  first.catch(() => undefined);
  try {
    yield await load(attempt);
    for (let next = await first; !next.done; next = await changes.next()) yield next.value;
  } finally {
    controller.abort();
  }
}

/** Resolves after a time, or as soon as the signal is aborted. */
export function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish);
  });
}
