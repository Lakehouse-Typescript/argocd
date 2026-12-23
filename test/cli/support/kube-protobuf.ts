/** Stands between the original client, which sends protobuf to Kubernetes, and a server that only knows JSON. */
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { WireReader } from '../../../src/rpc/wire.ts';

type Kind = 'text' | 'bytes' | 'map' | 'byteMap' | Schema;
/** Fields of a message by number. A name with `[]` stands for a list. */
interface Schema {
  readonly [number: number]: readonly [name: string, kind: Kind];
}

const OWNER: Schema = {
  5: ['apiVersion', 'text'],
  1: ['kind', 'text'],
  3: ['name', 'text'],
  4: ['uid', 'text'],
};
const METADATA: Schema = {
  1: ['name', 'text'],
  2: ['generateName', 'text'],
  3: ['namespace', 'text'],
  5: ['uid', 'text'],
  6: ['resourceVersion', 'text'],
  11: ['labels', 'map'],
  12: ['annotations', 'map'],
  13: ['ownerReferences[]', OWNER],
  14: ['finalizers[]', 'text'],
};
const RULE: Schema = {
  1: ['verbs[]', 'text'],
  2: ['apiGroups[]', 'text'],
  3: ['resources[]', 'text'],
  4: ['resourceNames[]', 'text'],
  5: ['nonResourceURLs[]', 'text'],
};
const SUBJECT: Schema = {
  1: ['kind', 'text'],
  2: ['apiGroup', 'text'],
  3: ['name', 'text'],
  4: ['namespace', 'text'],
};
const ROLE_REF: Schema = { 1: ['apiGroup', 'text'], 2: ['kind', 'text'], 3: ['name', 'text'] };
const ROLE: Schema = { 1: ['metadata', METADATA], 2: ['rules[]', RULE] };
const BINDING: Schema = { 1: ['metadata', METADATA], 2: ['subjects[]', SUBJECT], 3: ['roleRef', ROLE_REF] };

const KINDS: Readonly<Record<string, Schema>> = {
  ServiceAccount: { 1: ['metadata', METADATA] },
  Secret: {
    1: ['metadata', METADATA],
    2: ['data', 'byteMap'],
    3: ['type', 'text'],
    4: ['stringData', 'map'],
  },
  ConfigMap: { 1: ['metadata', METADATA], 2: ['data', 'map'] },
  ClusterRole: ROLE,
  Role: ROLE,
  ClusterRoleBinding: BINDING,
  RoleBinding: BINDING,
  DeleteOptions: { 4: ['propagationPolicy', 'text'], 5: ['dryRun[]', 'text'] },
};

/** The frame around each object. */
const UNKNOWN: Schema = {
  1: ['type', { 1: ['apiVersion', 'text'], 2: ['kind', 'text'] }],
  2: ['raw', 'bytes'],
};

function readMessage(bytes: Uint8Array, schema: Schema): Record<string, unknown> {
  const reader = new WireReader(bytes);
  const message: Record<string, unknown> = {};
  while (reader.position < reader.end) {
    const start = reader.position;
    const [name, kind] = schema[Math.floor(reader.varint() / 8)] ?? [];
    if (name === undefined || kind === undefined) reader.skip(start);
    else if (name.endsWith('[]')) {
      const list = name.slice(0, -2);
      const items = message[list];
      message[list] = [...(Array.isArray(items) ? items : []), readValue(reader, kind)];
    } else if (kind === 'map' || kind === 'byteMap')
      message[name] = { ...Object(message[name]), ...Object(readValue(reader, kind)) };
    else {
      const value = readValue(reader, kind);
      if (value !== '') message[name] = value;
    }
  }
  return message;
}

function readValue(reader: WireReader, kind: Kind): unknown {
  if (kind === 'text') return reader.text();
  if (kind === 'bytes') return reader.bytes();
  if (kind === 'map' || kind === 'byteMap') {
    const entry = readMessage(reader.bytes(), { 1: ['key', 'text'], 2: ['value', 'bytes'] });
    const value = Buffer.from(Object(entry['value'] ?? ''));
    return { [String(entry['key'])]: value.toString(kind === 'map' ? 'utf8' : 'base64') };
  }
  return readMessage(reader.bytes(), kind);
}

/** The JSON of an object in the protobuf format of Kubernetes. */
function toJson(body: Buffer): string {
  const { type, raw } = readMessage(body.subarray(4), UNKNOWN);
  const { apiVersion, kind } = Object(type);
  const schema = KINDS[String(kind)];
  if (schema === undefined) throw new Error(`the test cannot read ${apiVersion} ${kind} in protobuf`);
  // Every group has its own name for these options. They mean the same.
  const version = kind === 'DeleteOptions' ? 'v1' : apiVersion;
  return JSON.stringify({ apiVersion: version, kind, ...readMessage(raw as Buffer, schema) });
}

/** A document in protobuf that only has a version. */
const OPENAPI = Buffer.from('\x0a\x032.0');

async function forward(
  server: string,
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  if (request.url?.startsWith('/openapi/v2')) {
    response.end(OPENAPI);
    return;
  }
  const { 'content-type': type = '', authorization = '' } = request.headers;
  const isProtobuf = type === 'application/vnd.kubernetes.protobuf';
  const body = await buffer(request);
  const { method = 'GET', url = '/' } = request;
  const answer = await fetch(server + url, {
    method,
    headers: {
      authorization,
      accept: 'application/json',
      'content-type': isProtobuf ? 'application/json' : type,
    },
    ...(body.length > 0 && { body: isProtobuf ? toJson(body) : body }),
    signal,
  });
  response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? '' });
  // Watches only learn that they have begun when the headers arrive.
  response.flushHeaders();
  if (answer.body !== null) await pipeline(answer.body, response);
}

/** Starts the translator in front of `server`. */
export async function translateProtobuf(
  server: string,
): Promise<{ address: string; close(): Promise<void> }> {
  const proxy = createServer((request, response) => {
    const abandoned = new AbortController();
    response.once('close', () => abandoned.abort());
    forward(server, request, response, abandoned.signal).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end(String(error));
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const { port } = proxy.address() as AddressInfo;
  return {
    address: `http://127.0.0.1:${port}`,
    close: async () => {
      const closed = once(proxy, 'close');
      proxy.close();
      proxy.closeAllConnections();
      await closed;
    },
  };
}
