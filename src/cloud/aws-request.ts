/** Requests to the services of AWS: signed, repeated when AWS is overloaded, with the errors that AWS explains. */
import { retry } from '../async.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { getString, parseJson } from '../json/index.ts';
import type { AwsService } from './aws-endpoint.ts';
import { type AwsCredentials, signRequest } from './aws-signature.ts';
import type { CloudAnswer, CloudSend } from './http.ts';

/** A POST request to a service. */
export interface AwsRequest {
  readonly service: AwsService;
  readonly region: string;
  readonly url: URL;
  /** Header fields by lower-case name. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Without them the request is not signed. */
  readonly credentials?: AwsCredentials | undefined;
  /** Types of errors that mean that something does not exist. */
  readonly notFound?: readonly string[];
  readonly send: CloudSend;
  readonly signal: AbortSignal | undefined;
}

/** Sends a request and returns the successful answer. */
export function postToAws(request: AwsRequest): Promise<CloudAnswer> {
  const { service, region, url, headers, body, credentials, notFound = [], send, signal } = request;
  const attempt = async (): Promise<CloudAnswer> => {
    const scope = { region, service: service.name, date: new Date() };
    const signed = credentials ? signRequest(url, headers, body, credentials, scope) : { ...headers };
    const answer = await send({ url: url.href, method: 'POST', headers: signed, body, signal });
    if (answer.status !== 200) throw describeError(answer, notFound);
    return answer;
  };
  const isRetryable = (error: unknown): boolean => isArgoError(error, 'UNAVAILABLE');
  return retry(attempt, { attempts: 3, delayMs: 500, factor: 2, isRetryable, signal });
}

/** The text of an element in the XML that some services answer with. */
export const xmlText = (xml: string, name: string): string =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '';

/** The error of a call that AWS refused. */
function describeError({ status, headers, text }: CloudAnswer, notFound: readonly string[]): ArgoError {
  let type = xmlText(text, 'Code');
  let message = xmlText(text, 'Message');
  try {
    const body = parseJson(text);
    type = (getString(body, '__type') || type).replace(/^.*#/, '');
    message = getString(body, 'message') || getString(body, 'Message');
  } catch {
    // It was XML.
  }
  const isTemporary =
    status === 429 || status >= 500 || /Throttl|TooManyRequests|RequestLimitExceeded/.test(type);
  const code = notFound.includes(type) ? 'NOT_FOUND' : isTemporary ? 'UNAVAILABLE' : 'PERMISSION_DENIED';
  // The next lines show what AWS has signed, with the session token.
  message = message.split('\n', 1)[0] ?? '';
  const id = headers['x-amzn-requestid'] ?? xmlText(text, 'RequestId');
  const context = `https response error StatusCode: ${status}, RequestID: ${id}`;
  return new ArgoError(code, `${context}, api error ${type || 'UnknownError'}: ${message || 'UnknownError'}`);
}
