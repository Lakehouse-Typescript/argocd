/** Lets a Kubernetes API server that only knows JSON take the events that the original sends as protobuf. */
import { createServer, request as sendRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import type { TestContext } from 'node:test';
import { readFields } from '../../../src/rpc/wire.ts';

const PROTOBUF = 'application/vnd.kubernetes.protobuf';

/** A type: its fields by number, with their names and types. */
type Schema = Readonly<Record<number, readonly [name: string, type: Schema | 'text' | 'number' | 'map']>>;

const texts = (...names: string[]): Schema =>
  Object.fromEntries(names.map((name, index) => [index + 1, [name, 'text']]));
const TIME: Schema = { 1: ['seconds', 'number'] };
/** What Argo CD sets of an event. */
const EVENT: Schema = {
  1: [
    'metadata',
    {
      1: ['name', 'text'],
      3: ['namespace', 'text'],
      11: ['labels', 'map'],
      12: ['annotations', 'map'],
    },
  ],
  2: ['involvedObject', texts('kind', 'namespace', 'name', 'uid', 'apiVersion', 'resourceVersion')],
  3: ['reason', 'text'],
  4: ['message', 'text'],
  5: ['source', texts('component', 'host')],
  6: ['firstTimestamp', TIME],
  7: ['lastTimestamp', TIME],
  8: ['count', 'number'],
  9: ['type', 'text'],
};

function decode(bytes: Buffer, schema: Schema): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  readFields(bytes, 'message', (number, reader) => {
    const [name, type] = schema[number] ?? [];
    if (name === undefined) return false;
    if (type === 'number') result[name] = Number(reader.int64());
    else {
      const content = reader.bytes();
      const text = content.toString('utf8');
      if (typeof type === 'object') result[name] = decode(content, type);
      else if (type === 'text') {
        if (text !== '') result[name] = text;
      } else {
        const entry = decode(content, texts('key', 'value'));
        result[name] = { ...(result[name] as object), [String(entry['key'])]: entry['value'] ?? '' };
      }
    }
    return true;
  });
  return result;
}

/** Reads an event with the prefix that Kubernetes gives its messages. */
function eventOf(body: Buffer): object {
  let event: Record<string, unknown> = {};
  readFields(body.subarray(4), 'Unknown', (number, reader) => {
    if (number !== 2) return false;
    event = decode(reader.bytes(), EVENT);
    return true;
  });
  const timeOf = (name: string): string =>
    new Date((event[name] as { seconds: number }).seconds * 1000).toISOString().replace('.000', '');
  const times = { firstTimestamp: timeOf('firstTimestamp'), lastTimestamp: timeOf('lastTimestamp') };
  return { apiVersion: 'v1', kind: 'Event', ...event, ...times };
}

/** An OpenAPI document with nothing but its version. The original only reads it as protobuf. */
const EMPTY_OPENAPI = Buffer.from('\x0a\x032.0', 'latin1');

/** Starts the proxy. Returns its URL. */
export async function startJsonProxy(t: TestContext, target: string): Promise<string> {
  const { hostname, port } = new URL(target);
  const server = createServer(async (request, response) => {
    const { method, url, headers } = request;
    if (url?.startsWith('/openapi/v2')) {
      response.end(EMPTY_OPENAPI);
      return;
    }
    let body = await buffer(request);
    if (headers['content-type'] === PROTOBUF) {
      body = Buffer.from(/\/events($|\?)/.test(url ?? '') ? JSON.stringify(eventOf(body)) : '{}');
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(body.length);
    }
    const forwarded = sendRequest({ hostname, port, method, path: url, headers });
    forwarded.on('response', (answer) => {
      response.writeHead(answer.statusCode ?? 0, answer.headers);
      answer.on('error', () => response.destroy());
      answer.pipe(response);
    });
    forwarded.on('error', () => response.destroy());
    response.on('close', () => forwarded.destroy());
    forwarded.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
