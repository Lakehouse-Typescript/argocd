/** Messages to phones through Pushover. The recipient is the key of a user or a group. */
import { ArgoError } from '../../errors.ts';
import { decodeJson, integer, list, struct, text } from '../../settings/go-decode.ts';
import { encodeForm } from '../http.ts';
import { httpClient, serviceFactory } from './service.ts';

const URL = 'https://api.pushover.net/1/messages.json';
const MAX_LENGTH = 1024;
const KEY = /^[A-Za-z0-9]{30}$/;

const options = struct('services.PushoverOptions', { token: text });
const answer = struct('Response', { status: { ...integer, type: 'int' }, errors: list(text) });

/** Sends the message. */
export const pushover = serviceFactory(options, ({ token = '' }, context) => ({
  async send({ message = '' }, { recipient }, signal) {
    const problem = findProblem(token, recipient, message);
    if (problem !== undefined) throw new ArgoError('INVALID_ARGUMENT', `pushover: ${problem}`);
    const response = await httpClient(context, {}, URL).send(
      {
        method: 'POST',
        url: URL,
        headers: [['Content-Type', 'application/x-www-form-urlencoded']],
        body: encodeForm(Object.entries({ token, user: recipient, message, priority: '0' })),
      },
      signal,
    );
    if (response.status >= 500) throw new ArgoError('UNAVAILABLE', 'pushover: http error');
    const { status, errors = [] } = decodeJson(response.body, answer) ?? {};
    if (status !== 1) throw new ArgoError('UNAVAILABLE', ['Errors:', ...errors].join('\n'));
  },
}));

function findProblem(token: string, recipient: string, message: string): string | undefined {
  if (token === '') return 'empty API token';
  if (!KEY.test(token)) return 'invalid API token';
  if (recipient === '') return 'empty recipient token';
  if (!KEY.test(recipient)) return 'invalid recipient token';
  if (message === '') return 'message empty';
  return [...message].length > MAX_LENGTH ? 'message too long' : undefined;
}
