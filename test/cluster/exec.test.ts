/** Commands in containers: what cannot be tried with a real cluster. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { KubeClient } from '../../src/cluster/client.ts';

/** A message in one unmasked frame. */
const frame = (channel: number, content: string): Buffer =>
  Buffer.concat([Buffer.from([0x82, content.length + 1, channel]), Buffer.from(content)]);

test('output that arrives together with the connection', async (t) => {
  const server = createServer((socket) => {
    socket.once('data', (request) => {
      const key = /sec-websocket-key: (.+)\r\n/i.exec(String(request))?.[1] ?? '';
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      const answer = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        'Sec-WebSocket-Protocol: v5.channel.k8s.io',
        '\r\n',
      ];
      const output = [frame(1, 'hello'), frame(3, '{"status":"Success"}')];
      socket.write(Buffer.concat([Buffer.from(answer.join('\r\n')), ...output]));
      // The client says goodbye.
      socket.once('data', () => socket.end());
    });
    socket.on('error', () => undefined);
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = new KubeClient({
    server: `http://127.0.0.1:${port}`,
    config: { tlsClientConfig: { insecure: false } },
  });
  t.after(() => client.close());
  const session = await client.exec('default', 'pod', { command: ['echo', 'hello'] });
  t.after(() => session.close());
  assert.equal(await text(session.stdout), 'hello');
  assert.equal(await session.exitCode, 0);
});
