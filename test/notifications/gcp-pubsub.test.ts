/** Messages for Google Cloud Pub/Sub. The original uses gRPC, so the requests are compared with Google's documentation. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { gcpPubsub } from '../../src/notifications/services/gcp-pubsub.ts';
import type { Notification } from '../../src/notifications/services/notification.ts';
import { FakeNetwork, type FakeResponse, type RecordedRequest } from './support.ts';

const EMULATOR = { PUBSUB_EMULATOR_HOST: 'pubsub.example.com:8085' };

async function publish(
  notification: Notification,
  recipient: string,
  responses: FakeResponse[] = [{ body: '{"messageIds": ["1"]}' }],
  env: NodeJS.ProcessEnv = EMULATOR,
  times = 1,
): Promise<RecordedRequest[]> {
  const network = new FakeNetwork(responses);
  const http = { logger: silentLogger, env, connect: network.connect };
  const context = { logger: silentLogger, http, now: Date.now };
  try {
    const service = gcpPubsub('{topic: default-topic, project: my-project}', context);
    for (let i = 0; i < times; i++) {
      await service.send(notification, { service: 'gcppubsub', recipient }, AbortSignal.timeout(5000));
    }
    return network.requests;
  } finally {
    await network.close();
  }
}

const bodyOf = (request: RecordedRequest | undefined): unknown =>
  JSON.parse(request?.raw.split('\r\n\r\n')[1] ?? 'null');

describe('Google Cloud Pub/Sub', () => {
  it('publishes the message with its attributes', async () => {
    const attributes = new Map([['a', 'b <c>']]);
    const [request] = await publish({ message: 'hello ✓', gcppubsub: { attributes } }, 'my-topic');
    const start =
      'POST http://pubsub.example.com:8085/v1/projects/my-project/topics/my-topic:publish HTTP/1.1\r\n';
    assert.ok(request?.raw.startsWith(start), request?.raw);
    assert.deepEqual(bodyOf(request), {
      messages: [{ data: Buffer.from('hello ✓').toString('base64'), attributes: { a: 'b <c>' } }],
    });
  });

  it('uses the topic of the settings when there is no recipient', async () => {
    const [request] = await publish({ message: 'm' }, '');
    assert.match(request?.raw ?? '', /topics\/default-topic:publish/);
    assert.deepEqual(bodyOf(request), { messages: [{ data: 'bQ==' }] });
  });

  it('shows errors like gRPC', async () => {
    const body = JSON.stringify({ error: { code: 404, message: 'Resource not found', status: 'NOT_FOUND' } });
    await assert.rejects(publish({ message: 'm' }, 'x', [{ status: 404, body }]), {
      message: 'rpc error: code = NotFound desc = Resource not found',
    });
  });

  it('tries again when the server fails', async () => {
    assert.equal((await publish({ message: 'm' }, 'x', [{ status: 503 }, { body: '{}' }])).length, 2);
  });

  it('refuses topics that lead to another place of the API', async () => {
    await assert.rejects(publish({ message: 'm' }, '..'), /not valid/);
    const [request] = await publish({ message: 'm' }, 'a/../b');
    assert.match(request?.raw ?? '', /topics\/a%2F\.\.%2Fb:publish/);
  });

  it('gets a token from the metadata server once', async () => {
    const token = { body: '{"access_token": "abc", "expires_in": 3600}' };
    const env = { GCE_METADATA_HOST: 'metadata.example.com' };
    const requests = await publish({ message: 'm' }, 'x', [token, { body: '{}' }], env, 2);
    const path = 'http://metadata.example.com/computeMetadata/v1/instance/service-accounts/default/token';
    assert.deepEqual(
      requests.map(({ host }) => host),
      [`plain:${path}`, 'pubsub.googleapis.com:443', 'pubsub.googleapis.com:443'],
    );
    assert.match(requests[0]?.raw ?? '', /^Metadata-Flavor: Google\r$/m);
    assert.match(requests[1]?.raw ?? '', /^Authorization: Bearer abc\r$/m);
  });
});
