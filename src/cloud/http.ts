/** Requests to the token and metadata services of clouds, with limits for time and size. */
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { type HttpRequest, readBody, sendRequest } from '../git/http.ts';
import { type JsonObject, parseJsonObject } from '../json/index.ts';
import { userAgent } from '../version.ts';

const TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 1024 * 1024;

/** A complete answer. */
export interface CloudAnswer {
  readonly status: number;
  /** The status with its reason, for example `404 Not Found`. */
  readonly statusText: string;
  /** Header fields by lower-case name. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly text: string;
}

/** Sends a request and reads the whole answer, whatever its status is. */
export type CloudSend = (request: HttpRequest) => Promise<CloudAnswer>;

/** Sends a request once. It does not follow redirects, because they would lead away with the credentials. */
export const sendCloudRequest: CloudSend = async (request) => {
  const response = await sendRequest({
    ...request,
    headers: { 'user-agent': userAgent('argocd'), ...request.headers },
    maxRedirects: 0,
    timeoutMs: request.timeoutMs ?? TIMEOUT_MS,
  });
  const { status, statusText, headers } = response;
  return { status, statusText, headers, text: (await readBody(response, MAX_ANSWER_BYTES)).toString('utf8') };
};

/** Reads the JSON object that `origin` answered with. */
export function readAnswer(text: string, origin: string): JsonObject {
  try {
    return parseJsonObject(text);
  } catch {
    // The error of the parser quotes the text, which can be a secret.
    throw new ArgoError('UNAUTHENTICATED', `the answer of ${origin} is not a JSON object`);
  }
}

/** Settings for a metadata service of the own machine: a proxy cannot reach it and must not see what it says. */
export const DIRECT = { proxy: { proxy: 'http://none.invalid', noProxy: '*' } } as const;

/** Waits for some work and puts `context, ` before the message of its error, as the SDK of AWS does. */
export async function inStep<T>(context: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const code = isArgoError(error) ? error.code : 'INTERNAL';
    throw new ArgoError(code, `${context}, ${errorMessage(error)}`, { cause: error });
  }
}
