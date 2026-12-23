/** Server reflection, with which tools such as grpcurl ask a server for its services. */
import { readFileSync } from 'node:fs';
import type { JsonObject } from '../json/index.ts';
import type { Method } from './dispatch.ts';
import { RpcError, Status } from './status.ts';
import { DELIMITED, readFields, VARINT, WireWriter } from './wire.ts';

/** A .proto file that clients can get. */
interface DescriptorFile {
  readonly path: string;
  /** Full names of everything that the file declares. */
  readonly symbols: readonly string[];
  /** The `FileDescriptorProto` in base64. */
  readonly descriptor: string;
}

/** What a client asks for. The numbers are those of the fields in `ServerReflectionRequest`. */
const FILE_BY_NAME = 3;
const FILE_OF_SYMBOL = 4;
const FILE_OF_EXTENSION = 5;
const EXTENSIONS_OF_TYPE = 6;
const LIST_SERVICES = 7;

/**
 * The methods of both versions of the reflection service. Clients get the names of all services, but the types only of
 * the health and the reflection service, as from the original.
 */
export function reflectionMethods(serviceNames: () => Iterable<string>): Method[] {
  const url = new URL('../../assets/rpc-descriptors.json', import.meta.url);
  const files: DescriptorFile[] = JSON.parse(readFileSync(url, 'utf8'));
  return ['v1', 'v1alpha'].map((version) => ({
    path: `/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`,
    isClientStream: true,
    isServerStream: true,
    decode: (bytes) => ({ bytes }),
    encode: (message) => ('bytes' in message && message.bytes instanceof Uint8Array ? message.bytes : EMPTY),
    handle: (requests) => answers(requests, files, serviceNames),
  }));
}

const EMPTY = new Uint8Array();

async function* answers(
  requests: JsonObject | AsyncIterable<JsonObject>,
  files: readonly DescriptorFile[],
  serviceNames: () => Iterable<string>,
): AsyncGenerator<object> {
  if (!(Symbol.asyncIterator in requests)) return;
  for await (const { bytes } of requests as AsyncIterable<JsonObject>)
    if (bytes instanceof Uint8Array) yield { bytes: answer(bytes, files, serviceNames) };
}

function answer(
  request: Uint8Array,
  files: readonly DescriptorFile[],
  serviceNames: () => Iterable<string>,
): Uint8Array {
  const { host, question, name } = readRequest(request);
  const writer = new WireWriter();
  switch (question) {
    case FILE_BY_NAME:
      writeFile(
        writer,
        files.find(({ path }) => path === name),
      );
      break;
    case FILE_OF_SYMBOL:
      writeFile(
        writer,
        files.find(({ symbols }) => symbols.includes(name)),
      );
      break;
    case FILE_OF_EXTENSION:
      writeFile(writer, undefined);
      break;
    case EXTENSIONS_OF_TYPE:
      // There are no extensions.
      if (files.some(({ symbols }) => symbols.includes(name)))
        writer.messageField(5, () => writer.textField(1, name));
      else writeNotFound(writer);
      break;
    case LIST_SERVICES: {
      const names = [...serviceNames()].sort().reverse();
      writer.messageField(6, () => {
        for (const service of names) writer.messageField(1, () => writer.textField(1, service));
      });
      break;
    }
    default:
      throw new RpcError(Status.InvalidArgument, 'invalid MessageRequest: <nil>');
  }
  writer.bytes(request);
  writer.tag(2, DELIMITED);
  if (host !== '') writer.textField(1, host);
  return writer.finish();
}

function readRequest(bytes: Uint8Array): { host: string; question: number; name: string } {
  const request = { host: '', question: 0, name: '' };
  readFields(bytes, 'ServerReflectionRequest', (number, reader) => {
    if (reader.wireType !== DELIMITED || number > LIST_SERVICES) return false;
    if (number === 1) request.host = reader.text();
    if (number < FILE_BY_NAME) return number === 1;
    request.question = number;
    request.name = number === FILE_OF_EXTENSION ? '' : reader.text();
    return number !== FILE_OF_EXTENSION;
  });
  return request;
}

function writeFile(writer: WireWriter, file: DescriptorFile | undefined): void {
  if (file === undefined) {
    writeNotFound(writer);
    return;
  }
  writer.messageField(4, () => {
    writer.bytes(Buffer.from(file.descriptor, 'base64'));
    writer.tag(1, DELIMITED);
  });
}

function writeNotFound(writer: WireWriter): void {
  writer.messageField(7, () => {
    writer.textField(2, 'proto: not found');
    writer.unsigned(Status.NotFound);
    writer.tag(1, VARINT);
  });
}
