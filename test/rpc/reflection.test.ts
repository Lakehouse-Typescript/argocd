import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JsonObject } from '../../src/json/index.ts';
import { ServerCall } from '../../src/rpc/call.ts';
import { Dispatcher } from '../../src/rpc/dispatch.ts';
import { HealthService } from '../../src/rpc/health.ts';
import { Metadata } from '../../src/rpc/metadata.ts';
import { reflectionMethods } from '../../src/rpc/reflection.ts';
import { VARINT, WireWriter } from '../../src/rpc/wire.ts';
import { originalAnswers } from '../support/conformance.ts';
import { streamOf } from './support.ts';

/** A request with one field, and maybe a host. */
function requestOf(field: number, name: string, host = ''): Buffer {
  const writer = new WireWriter();
  if (field > 0) writer.textField(field, name);
  if (host !== '') writer.textField(1, host);
  return writer.finish();
}

function extensionRequest(type: string, extension: number): Buffer {
  const writer = new WireWriter();
  writer.messageField(5, () => {
    writer.unsigned(extension);
    writer.tag(2, VARINT);
    writer.textField(1, type);
  });
  return writer.finish();
}

/** Go puts a no-break space into this message in some programs, on purpose, but not in Argo CD. */
const withPlainSpace = (message: string): string =>
  Buffer.from(
    Buffer.from(message, 'base64')
      .toString('latin1')
      .replace('\x15\b\x05\x12\x11proto:\xc2\xa0', '\x14\b\x05\x12\x10proto: '),
    'latin1',
  ).toString('base64');

test('services and their types, like the original', async () => {
  const symbols = [
    'grpc.health.v1.Health',
    'grpc.health.v1.Health.Check',
    'grpc.health.v1.HealthCheckResponse.SERVING',
    'grpc.reflection.v1.ServerReflection',
    'grpc.reflection.v1alpha.ServerReflection',
    'version.VersionService',
    'nothing',
    '',
  ];
  const requests = [
    requestOf(7, '*', 'example.com'),
    ...symbols.map((name) => requestOf(4, name)),
    ...symbols.map((name) => requestOf(6, name)),
    requestOf(3, 'grpc/health/v1/health.proto', 'example.com'),
    requestOf(3, 'grpc/reflection/v1/reflection.proto'),
    requestOf(3, 'server/version/version.proto'),
    extensionRequest('grpc.health.v1.HealthCheckRequest', 1),
    requestOf(0, ''),
    requestOf(7, ''),
  ];
  const versions = ['v1', 'v1alpha'];
  const calls = versions.map((version) => ({
    op: 'reflection',
    p: { version, requests: requests.map((request) => request.toString('base64')) },
  }));
  const originals = originalAnswers('rpc/reflection', calls, '/opt/oracle/bin/oracle-rpc');
  const dispatcher: Dispatcher = new Dispatcher({
    services: { 'version.VersionService': { version: async () => ({}) } },
    methods: [...new HealthService().methods, ...reflectionMethods(() => dispatcher.serviceNames)],
  });
  for (const [i, version] of versions.entries()) {
    const method = dispatcher.method(`/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`);
    const messages: string[] = [];
    const call = new ServerCall({
      method,
      metadata: new Metadata(),
      peer: { address: '', port: 0 },
      deadline: undefined,
      signal: new AbortController().signal,
    });
    const { code } = await dispatcher.answer(method, call, {
      requests: streamOf<JsonObject>(...requests.map((request) => method.decode(request))),
      send: async (message) => void messages.push(Buffer.from(method.encode(message)).toString('base64')),
    });
    const original = originals[i]?.result as { messages: string[]; code: number };
    assert.deepEqual({ messages, code }, { ...original, messages: original.messages.map(withPlainSpace) });
  }
});
