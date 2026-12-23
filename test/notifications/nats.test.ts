/** Messages for NATS: what the client sends to the server, compared with the original. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import { silentLogger } from '../../src/log.ts';
import { nats } from '../../src/notifications/services/nats.ts';
import { originalAnswers } from '../support/conformance.ts';
import { ORACLE } from './support.ts';

interface Case {
  name: string;
  options?: object;
  message?: string;
  recipient?: string;
  info?: object;
  /** What the server answers to the login instead of `PONG`. */
  reply?: string;
}

/** Made for this test. */
const SEED = 'SUAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB6IC5CQ';
const URL_WITH = (userinfo: string): string => `nats://${userinfo}@127.0.0.1:@PORT@`;
const INFO = { server_id: 'x', version: '2.10.0', headers: true, max_payload: 100, proto: 1, nonce: 'abc' };

const CASES: Case[] = [
  { name: 'message', message: 'hello ü ✓' },
  { name: 'empty message', message: '' },
  { name: 'headers', options: { headers: { foo: 'bar', 'X-B': ' a\r\nb ', a: '', 'in valid': 'x' } } },
  {
    name: 'headers that the server does not know',
    options: { headers: { a: 'b' } },
    info: { ...INFO, headers: false },
  },
  { name: 'server without headers', info: { ...INFO, headers: false } },
  { name: 'user', options: { username: 'user', password: 'p"<' } },
  { name: 'user without a password', options: { username: 'user' } },
  { name: 'user in the address', options: { url: URL_WITH('a%40b:c'), username: 'user', password: 'pass' } },
  { name: 'token in the address', options: { url: URL_WITH('token') } },
  { name: 'key', options: { nkey: SEED } },
  { name: 'key and user', options: { nkey: SEED, username: 'user', password: 'pass' } },
  { name: 'key without a nonce', options: { nkey: SEED }, info: { ...INFO, nonce: '' } },
  { name: 'invalid key', options: { nkey: SEED.replace('ACAQ', 'ACAR') } },
  { name: 'address without a scheme', options: { url: '127.0.0.1:@PORT@' } },
  { name: 'several addresses', options: { url: 'nats://127.0.0.1:@PORT@, nats://127.0.0.1:@PORT@/' } },
  { name: 'message that is too long', message: 'x'.repeat(101) },
  { name: 'no subject', recipient: '' },
  { name: 'wrong password', reply: "-ERR 'Authorization Violation'" },
  { name: 'server without TLS', options: { url: 'tls://127.0.0.1:@PORT@' } },
];

const optionsOf = ({ options }: Case): string =>
  JSON.stringify({ url: 'nats://127.0.0.1:@PORT@', ...options });

async function serve(
  socket: Socket,
  { info = INFO, reply = 'PONG' }: Case,
  transcripts: string[],
): Promise<void> {
  const index = transcripts.push('') - 1;
  socket.on('error', () => undefined);
  socket.write(`INFO ${JSON.stringify(info)}\r\n`);
  for await (const chunk of socket as AsyncIterable<Buffer>) {
    transcripts[index] += chunk.toString('utf8');
    if (chunk.includes('PING\r\n')) socket.write(`${reply}\r\n`);
  }
}

async function send(natsCase: Case): Promise<{ transcripts: string[]; error?: string }> {
  const transcripts: string[] = [];
  const server = createServer(
    { allowHalfOpen: false },
    (socket) => void serve(socket, natsCase, transcripts),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address !== null && typeof address === 'object' ? address.port : 0;
  const context = { logger: silentLogger, http: { logger: silentLogger, env: {} }, now: Date.now };
  const { message = 'm', recipient = 'subject.a' } = natsCase;
  try {
    const service = nats(optionsOf(natsCase).replaceAll('@PORT@', String(port)), context);
    await service.send({ message }, { service: 'nats', recipient }, AbortSignal.timeout(5000));
    return { transcripts };
  } catch (error) {
    return { transcripts, error: errorMessage(error) };
  } finally {
    server.close();
    await once(server, 'close');
  }
}

describe('NATS', () => {
  const expected = originalAnswers(
    'notifications/nats',
    CASES.map((natsCase) => {
      const { info = INFO, reply = '', message = 'm', recipient = 'subject.a' } = natsCase;
      return {
        op: 'nats',
        p: { options: optionsOf(natsCase), message, recipient, info: JSON.stringify(info), reply },
      };
    }),
    ORACLE,
  );
  for (const [index, natsCase] of CASES.entries()) {
    it(natsCase.name, async () => {
      const { result, error } = expected[index] ?? {};
      const { transcripts } = (result ?? { transcripts: [] }) as { transcripts: string[] };
      assert.deepEqual(await send(natsCase), { transcripts, ...(error === undefined ? {} : { error }) });
    });
  }
});
