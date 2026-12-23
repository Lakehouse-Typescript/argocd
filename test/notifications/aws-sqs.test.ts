/** Messages for AWS SQS. The original uses the AWS SDK, whose requests have more headers about itself. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { signRequest } from '../../src/applicationset/scm/aws.ts';
import { originalAnswers } from '../support/conformance.ts';
import { oracleCall, SQS_CASES } from './service-cases.ts';
import { ORACLE, type RecordedRequest, sendAll, serviceName, serviceWorld } from './support.ts';

const HEADERS = ['host', 'content-length', 'content-type', 'x-amz-target', 'x-amzn-query-mode'];

interface Request {
  line: string;
  headers: Record<string, string>;
  body: string;
}

function parse({ raw }: RecordedRequest): Request {
  const [head = '', body = ''] = raw.split('\r\n\r\n');
  const [line = '', ...fields] = head.split('\r\n');
  const headers = fields.map((field) => {
    const [name = '', value = ''] = field.split(/: (.*)/s);
    return [name.toLowerCase(), value];
  });
  return { line, headers: Object.fromEntries(headers), body };
}

/** The parts that matter for AWS. */
const essence = ({ line, headers, body }: Request): object => ({
  line,
  headers: HEADERS.map((name) => `${name}: ${headers[name]}`),
  body,
});

/** Whether the request has the signature that our code makes for the same request. */
function assertSigned({ line, headers, body }: Request, key: string, secret: string): void {
  const { authorization = '', 'x-amz-date': time = '' } = headers;
  const [, names = ''] = /SignedHeaders=([^,]*)/.exec(authorization) ?? [];
  const signed = names.split(';').map((name) => [name, headers[name] ?? '']);
  const date = new Date(time.replace(/(....)(..)(..T..)(..)/, '$1-$2-$3:$4:'));
  const scope = { region: 'us-east-1', service: 'sqs', date };
  const credentials = { accessKeyId: key, secretAccessKey: secret };
  const url = new URL(line.split(' ')[1] ?? '');
  assert.equal(
    signRequest(url, Object.fromEntries(signed), body, credentials, scope)['authorization'],
    authorization,
  );
}

describe('AWS SQS', () => {
  const expected = originalAnswers('notifications/aws-sqs', SQS_CASES.map(oracleCall), ORACLE);
  for (const [index, { name, service, settings, template, recipient, responses }] of SQS_CASES.entries()) {
    it(name, async () => {
      const { result, error } = expected[index] ?? {};
      const original = (result as { requests: RecordedRequest[] }).requests.map(parse);
      const destination = { service: serviceName(service), recipient: recipient ?? '' };
      const sent = await sendAll(serviceWorld(service, settings, template), destination, responses);
      const requests = sent.requests.map(parse);
      assert.deepEqual(requests.map(essence), original.map(essence));
      assert.equal(sent.error, error);
      const { key, secret } = settings as { key: string; secret: string };
      for (const request of [...requests, ...original]) assertSigned(request, key, secret);
    });
  }
});
