/** The requests that the services send, byte for byte compared with those of the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { originalAnswers } from '../support/conformance.ts';
import { normalizeRequest, oracleCall, SERVICE_CASES } from './service-cases.ts';
import { ORACLE, type RecordedRequest, sendAll, serviceName, serviceWorld } from './support.ts';

/** Errors with another text than those of the original. */
const OTHER_ERRORS: Record<string, string> = {
  'teams: invalid actions':
    'teams potential action unmarshalling error json: cannot unmarshal number into Go value of type []map[string]interface {}',
  'teams-workflows: invalid actions':
    'failed to generate message payload for teams-workflows: teams-workflows potential action unmarshalling error json: cannot unmarshal number into Go value of type []map[string]interface {}',
  'webhook: method a b':
    'a b https://example.com giving up after 1 attempt(s): net/http: invalid method "a b"',
  'webhook: address ftp://example.com':
    'POST ftp://example.com giving up after 1 attempt(s): Post "ftp://example.com": unsupported protocol scheme "ftp"',
  'webhook: address example.com/x':
    'POST invalid URL giving up after 1 attempt(s): Post "": unsupported protocol scheme ""',
  'webhook: address ':
    'POST invalid URL giving up after 1 attempt(s): Post "": unsupported protocol scheme ""',
  'webhook: address https://':
    'POST https://p giving up after 1 attempt(s): Post "https://": http: no Host in request URL',
  'webhook: redirect in a circle':
    'POST https://example.com giving up after 1 attempt(s): Post "https://example.com": stopped after 10 redirects',
  // The original dereferences a nil pointer.
  'opsgenie: blank key': 'API key cannot be blank.',
  'googlechat: invalid address': 'cannot send message: invalid URL',
  'github: token that fails':
    'could not refresh installation id 2\'s token: received non 2xx response status "401 Status" when fetching https://api.github.com/app/installations/2/access_tokens',
  'github: event without a payload': 'unexpected end of JSON input',
  'github: event with an invalid payload': 'invalid JSON',
  'github: everything': 'unexpected end of JSON input',
  'slack: invalid blocks':
    'failed to unmarshal blocks: json: cannot unmarshal number into Go struct field Blocks.type of type string',
};

const withoutTime = (error: string): string => error.replace(/reset in \d+m\d\ds/, 'reset in a while');

/**
 * Our errors do not show paths of URLs, as they may contain secrets, nor what a template put into a text. They also
 * say less about invalid JSON.
 */
const shortError = (error: string): string =>
  withoutTime(error)
    .replace(/^(?!POST https:\/\/api\.github)(.*)$/s, (text) =>
      text.replace(/(https?:\/\/[^/\s"]+)[^\s"]*/g, '$1'),
    )
    .replace(
      /invalid character '.' looking for beginning of value|unexpected end of JSON input/,
      'invalid JSON',
    )
    .replace(/^(failed to unmarshal \w+) '.*' : /s, '$1: ')
    .replace(/request to \{.* (https?:\S+) build\} has/s, 'request to $1 has')
    .replace(/request to map\[.*\] has/s, 'request to https://mm.example.com has');

describe('requests of the services', () => {
  const expected = originalAnswers('notifications/services', SERVICE_CASES.map(oracleCall), ORACLE);
  for (const [
    index,
    { name, service, settings, template, recipient, responses, times },
  ] of SERVICE_CASES.entries()) {
    it(name, async () => {
      const { result, error: expectedError }: OracleAnswer = expected[index] ?? {};
      const { requests: expectedRequests } = (result ?? {}) as { requests?: RecordedRequest[] | null };
      const world = serviceWorld(service, settings, template);
      const destination = { service: serviceName(service), recipient: recipient ?? '' };
      const { requests, error } = await sendAll(world, destination, responses, times);
      assert.equal(
        error && withoutTime(error),
        OTHER_ERRORS[name] ?? (expectedError && shortError(expectedError)),
      );
      assert.deepEqual(requests.map(normalizeRequest), (expectedRequests ?? []).map(normalizeRequest));
    });
  }
});
