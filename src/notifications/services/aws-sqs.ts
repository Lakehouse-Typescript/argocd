/** Messages in a queue of Amazon SQS. The recipient is the name of the queue, by default the one of the settings. */
import { randomUUID } from 'node:crypto';
import { signRequest } from '../../applicationset/scm/aws.ts';
import { ArgoError, isArgoError, withContext } from '../../errors.ts';
import { decodeJson, struct, text } from '../../settings/go-decode.ts';
import { goMap, goString, goStruct, optional, orderedJson } from '../go-types.ts';
import type { HttpClient, HttpResponse } from '../http.ts';
import { awsCredentials } from './aws-credentials.ts';
import type { Notification } from './notification.ts';
import { sendWithRetries } from './retry.ts';
import { httpClient, type ParseTemplate, serviceFactory, type Templater } from './service.ts';

/** Settings of a message. The original never sends the attributes. */
export const awsSqsNotification = goStruct('services.AwsSqsNotification', {
  messageAttributes: goMap(goString),
  messageGroupId: optional(goString),
});

/** Renders the group and the attributes. */
export function awsSqsTemplater(
  name: string,
  { messageAttributes, messageGroupId }: NonNullable<Notification['awssqs']>,
  parse: ParseTemplate,
): Templater {
  const group = parse(name, messageGroupId);
  return (notification, vars) => {
    const result = { ...notification.awssqs };
    notification.awssqs = result;
    if (messageAttributes?.size) {
      result.messageAttributes = new Map(
        [...messageAttributes].map(([key, source]) => {
          const template = parseOrSkip(name, source, parse);
          return [key, template?.(vars) || source];
        }),
      );
    }
    const id = group(vars);
    if (id !== '') result.messageGroupId = id;
  };
}

/** The original ignores attributes that are no valid template, but not those that fail. */
function parseOrSkip(
  name: string,
  source: string,
  parse: ParseTemplate,
): ReturnType<ParseTemplate> | undefined {
  try {
    return parse(name, source);
  } catch (error) {
    if (isArgoError(error)) return undefined;
    throw error;
  }
}

const options = struct('services.AwsSqsOptions', {
  queue: text,
  account: text,
  region: text,
  endpointUrl: text,
  key: text,
  secret: text,
});

const RETRIES = { max: 2, minWaitMs: 500, maxWaitMs: 20_000 };

/** Puts the message into the queue. */
export const awsSqs = serviceFactory(options, (settings, context) => {
  const { env } = context.http;
  const { queue = '', account, endpointUrl, key, secret } = settings;
  const region = settings.region || env['AWS_DEFAULT_REGION'] || env['AWS_REGION'] || '';
  return {
    async send({ message = '', awssqs }, { recipient }, signal) {
      if (!/^[a-z0-9-]+$/.test(region)) {
        throw new ArgoError(
          'CONFIG_INVALID',
          'operation error SQS: GetQueueUrl, Invalid Configuration: Missing Region',
        );
      }
      const url = new URL(
        endpointUrl || env['AWS_ENDPOINT_URL_SQS'] || env['AWS_ENDPOINT_URL'] || defaultUrl(region),
      );
      const credentials =
        key && secret
          ? { accessKeyId: key, secretAccessKey: secret }
          : await withContext('failed to retrieve credentials', awsCredentials(env, region, signal));
      const client = httpClient(context, {}, url.href);
      const call = (operation: string, input: object): Promise<string> => {
        const body = orderedJson(input, false);
        const headers = {
          'amz-sdk-invocation-id': randomUUID(),
          'content-length': String(Buffer.byteLength(body)),
          'content-type': 'application/x-amz-json-1.0',
          'x-amz-target': `AmazonSQS.${operation}`,
          'x-amzn-query-mode': 'true',
        };
        const scope = { region, service: 'sqs', date: new Date(context.now()) };
        const signed = signRequest(url, headers, body, credentials, scope);
        return callOperation(client, operation, url.href, Object.entries(signed), body, signal);
      };
      const queueInput = { QueueName: recipient || queue, QueueOwnerAWSAccountId: account || undefined };
      const { QueueUrl = '' } = decodeJson(await call('GetQueueUrl', queueInput), queueAnswer) ?? {};
      await call('SendMessage', {
        DelaySeconds: 10,
        MessageBody: message,
        MessageGroupId: awssqs?.messageGroupId || undefined,
        QueueUrl,
      });
    },
  };
});

const queueAnswer = struct('services.GetQueueUrlOutput', { QueueUrl: text });
const errorAnswer = struct('Error', { __type: text, message: text });

const defaultUrl = (region: string): string =>
  `https://sqs.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}/`;

async function callOperation(
  client: HttpClient,
  operation: string,
  url: string,
  headers: [string, string][],
  body: string,
  signal: AbortSignal,
): Promise<string> {
  const { response, error } = await sendWithRetries(
    client,
    { method: 'POST', url, headers, body },
    RETRIES,
    signal,
  );
  if (response?.status === 200) return response.body;
  const reason = response ? describe(response) : `request send failed, ${error?.message}`;
  throw new ArgoError('UNAVAILABLE', `operation error SQS: ${operation}, ${reason}`, { cause: error });
}

function describe({ status, headers, body }: HttpResponse): string {
  let answer: ReturnType<typeof errorAnswer.read> = {};
  try {
    answer = decodeJson(body, errorAnswer) ?? {};
  } catch {
    // The status has to be enough.
  }
  const type = answer.__type?.replace(/^.*#/, '') || 'UnknownError';
  return `https response error StatusCode: ${status}, RequestID: ${headers['x-amzn-requestid'] ?? ''}, ${type}: ${answer.message || 'UnknownError'}`;
}
