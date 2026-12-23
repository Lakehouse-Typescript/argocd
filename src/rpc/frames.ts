/** Messages in a byte stream: a flag byte, the length as four bytes, and the message. */
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { errorMessage } from '../errors.ts';
import { canceled } from './call.ts';
import { RpcError, Status } from './status.ts';

/** Size of the flag byte and the length. */
const HEADER_SIZE = 5;

/** Flag of the frame that ends a gRPC-Web answer and holds the trailers. */
export const TRAILER_FLAG = 0x80;

/** Puts a flag and the length before a message. */
export function frame(message: Uint8Array, flag = 0): Buffer {
  const framed = Buffer.allocUnsafe(HEADER_SIZE + message.length);
  framed[0] = flag;
  framed.writeUInt32BE(message.length, 1);
  framed.set(message, HEADER_SIZE);
  return framed;
}

/** One frame of a byte stream. */
export interface Frame {
  readonly flag: number;
  readonly message: Buffer;
}

/**
 * Reads the frames of a byte stream. Throws {@link RpcError} when a message is longer than `maxSize` or the stream
 * ends inside a frame. The bytes are kept as they came until a message is complete, so a sender that only announces a
 * long message costs no memory.
 */
export async function* readFrames(source: AsyncIterable<Uint8Array>, maxSize: number): AsyncGenerator<Frame> {
  const queue = new ByteQueue();
  let header: { flag: number; length: number } | undefined;
  for await (const chunk of source) {
    queue.push(chunk);
    for (;;) {
      if (header === undefined) {
        if (queue.length < HEADER_SIZE) break;
        const bytes = queue.take(HEADER_SIZE);
        header = { flag: bytes[0] ?? 0, length: bytes.readUInt32BE(1) };
        if (header.length > maxSize)
          throw exhausted(`grpc: received message larger than max (${header.length} vs. ${maxSize})`);
      }
      if (queue.length < header.length) break;
      const { flag, length } = header;
      header = undefined;
      yield { flag, message: queue.take(length) };
    }
  }
  if (header !== undefined || queue.length > 0) throw new RpcError(Status.Internal, 'unexpected EOF');
}

/** Longest message in bytes unless it is configured. */
export const MAX_MESSAGE_SIZE = 200 * 1024 * 1024;

/** Reads a message; an error gets the status that gRPC has for it. */
export function decodeMessage<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    const message = `grpc: failed to unmarshal the received message: ${errorMessage(error)}`;
    throw new RpcError(Status.Internal, message, { cause: error });
  }
}

/** Writes a message; an error gets the status that gRPC has for it. */
export function encodeMessage<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    const message = `grpc: error while marshaling: ${errorMessage(error)}`;
    throw new RpcError(Status.Internal, message, { cause: error });
  }
}

const exhausted = (message: string): RpcError => new RpcError(Status.ResourceExhausted, message);

/** The compression that both sides understand, as the header `grpc-encoding` names it. */
export const GZIP = 'gzip';

/** Options of {@link readMessages} and {@link packMessage}. */
export interface MessageOptions {
  /** Longest message in bytes, also after decompression. */
  maxSize: number;
  /** The header `grpc-encoding` of the sender; empty without compression. */
  encoding: string;
}

/** Reads the messages of a call and decompresses them. */
export async function* readMessages(
  source: AsyncIterable<Uint8Array>,
  { maxSize, encoding }: MessageOptions,
): AsyncGenerator<Buffer> {
  for await (const { flag, message } of readFrames(source, maxSize)) {
    if (flag > 1) throw new RpcError(Status.Internal, `grpc: received unexpected payload format ${flag}`);
    if (flag === 0) yield message;
    else if (encoding === GZIP) yield await decompress(message, maxSize);
    else throw new RpcError(Status.Internal, 'grpc: compressed flag set with identity or empty encoding');
  }
}

/** Puts a message into a frame, compressed when there is an encoding. */
export async function packMessage(
  message: Uint8Array,
  { maxSize, encoding }: MessageOptions,
): Promise<Buffer> {
  const isCompressed = encoding === GZIP && message.length > 0;
  const payload = isCompressed ? await promisify(gzip)(message) : message;
  if (payload.length > maxSize)
    throw exhausted(`trying to send message larger than max (${payload.length} vs. ${maxSize})`);
  return frame(payload, isCompressed ? 1 : 0);
}

async function decompress(message: Buffer, maxSize: number): Promise<Buffer> {
  try {
    return await promisify(gunzip)(message, { maxOutputLength: maxSize + 1 });
  } catch (error) {
    if (error instanceof RangeError)
      throw exhausted(`grpc: received message after decompression larger than max ${maxSize}`);
    throw new RpcError(Status.Internal, `grpc: failed to decompress the message: ${errorMessage(error)}`);
  }
}

/** Writes to a stream and waits until it takes more. Rejects when the stream is closed. */
export function writeTo(stream: Writable, data: Uint8Array | string): Promise<void> {
  if (stream.destroyed || stream.writableEnded) return Promise.reject(canceled());
  if (stream.write(data)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      stream.off('close', onClose);
      resolve();
    };
    const onClose = (): void => {
      stream.off('drain', onDrain);
      reject(canceled());
    };
    stream.once('drain', onDrain);
    stream.once('close', onClose);
  });
}

/** Chunks of bytes that are taken out in other sizes. */
class ByteQueue {
  #chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.length += chunk.length;
  }

  /** Takes `size` bytes; there must be as many. */
  take(size: number): Buffer {
    this.length -= size;
    const taken: Uint8Array[] = [];
    let missing = size;
    let used = 0;
    for (const chunk of this.#chunks) {
      if (missing === 0) break;
      if (chunk.length > missing) {
        taken.push(chunk.subarray(0, missing));
        this.#chunks[used] = chunk.subarray(missing);
        missing = 0;
      } else {
        taken.push(chunk);
        missing -= chunk.length;
        used++;
      }
    }
    this.#chunks = this.#chunks.slice(used);
    const [only] = taken;
    if (taken.length === 1 && only !== undefined)
      return Buffer.from(only.buffer, only.byteOffset, only.byteLength);
    return Buffer.concat(taken, size);
  }
}
