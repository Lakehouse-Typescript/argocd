/** Repeats HTTP requests like the library retryablehttp. */
import { sleep } from '../../async.ts';
import { type HttpClient, HttpError, type HttpRequest, type HttpResponse } from '../http.ts';

/** The longest pause that a server can ask for. The original does whatever the server says. */
const MAX_RETRY_AFTER_MS = 60_000;

/** How often and how long to wait. */
export interface Retries {
  /** Number of attempts after the first one. */
  max: number;
  minWaitMs: number;
  maxWaitMs: number;
}

/** True for answers that may be different the next time. */
const isTemporaryStatus = (status: number): boolean =>
  status === 429 || status === 0 || (status >= 500 && status !== 501);

/** How the last attempt ended. */
export interface LastAttempt {
  /** Number of attempts. */
  attempts: number;
  /** Missing when there was an error. */
  response?: HttpResponse;
  error?: HttpError;
  /** Whether the last attempt failed as well, so that another one might help. */
  gaveUp: boolean;
}

/** Sends a request again when there was no answer, or one that says that the server is busy or broken. */
export async function sendWithRetries(
  client: HttpClient,
  request: HttpRequest,
  { max, minWaitMs, maxWaitMs }: Retries,
  signal: AbortSignal,
): Promise<LastAttempt> {
  for (let attempts = 1; ; attempts++) {
    const last = await attempt(client, request, signal);
    if (!last.canRetry || attempts > max) return { ...last, attempts, gaveUp: last.canRetry };
    const wait = last.response && retryAfter(last.response);
    await sleep(wait ?? Math.min(minWaitMs * 2 ** (attempts - 1), maxWaitMs), signal);
  }
}

async function attempt(
  client: HttpClient,
  request: HttpRequest,
  signal: AbortSignal,
): Promise<{ response?: HttpResponse; error?: HttpError; canRetry: boolean }> {
  try {
    const response = await client.send(request, signal);
    return { response, canRetry: isTemporaryStatus(response.status) };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { error, canRetry: error.isTemporary };
  }
}

/** The pause that the server asks for, in milliseconds. */
export function retryAfter(response: HttpResponse): number | undefined {
  const header = response.headers['retry-after'];
  if (typeof header !== 'string' || header === '' || ![429, 503].includes(response.status)) return undefined;
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(wait) ? undefined : Math.min(Math.max(wait, 0), MAX_RETRY_AFTER_MS);
}
