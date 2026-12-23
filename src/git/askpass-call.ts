/**
 * Asks an {@link AskPassServer} for a user name or password. `git` starts a program with this for every prompt, so it
 * uses nothing but Node itself: a full gRPC library would take longer to load than the call.
 */
import { connect, constants } from 'node:http2';
import { connect as connectSocket } from 'node:net';

/** Where the original has its socket. */
const DEFAULT_SOCKET = '/tmp/reposerver-ask-pass.sock';

/** Returns what `git` asks for. Its environment names the socket and the credentials. Throws an `Error` with a reason. */
export async function readCredential(
  prompt: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const { ARGOCD_GIT_ASKPASS_NONCE: nonce = '', ARGOCD_ASK_PASS_SOCK: socket = '' } = env;
  if (nonce === '') throw new Error('ARGOCD_GIT_ASKPASS_NONCE is not set');
  const answer = await getCredentials(nonce, socket || DEFAULT_SOCKET);
  if (prompt.startsWith('Username')) return answer.get(1) ?? '';
  if (prompt.startsWith('Password')) return answer.get(2) ?? '';
  throw new Error(`unknown credential type '${prompt}'`);
}

function getCredentials(nonce: string, socketPath: string): Promise<Map<number, string>> {
  return new Promise((resolve, reject) => {
    const session = connect('http://localhost', { createConnection: () => connectSocket(socketPath) });
    session.on('error', reject);
    // The stream fails before the session, with the reason as its cause.
    const fail = (error: Error): void => reject(error.cause instanceof Error ? error.cause : error);
    const stream = session.request({
      [constants.HTTP2_HEADER_METHOD]: 'POST',
      [constants.HTTP2_HEADER_PATH]: '/askpass.AskPassService/GetCredentials',
      [constants.HTTP2_HEADER_CONTENT_TYPE]: 'application/grpc',
      [constants.HTTP2_HEADER_TE]: 'trailers',
    });
    const chunks: Buffer[] = [];
    let status: Record<string, unknown> = {};
    stream.on('response', (headers) => {
      status = headers;
    });
    stream.on('trailers', (trailers) => {
      status = trailers;
    });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', fail);
    stream.on('end', () => {
      session.close();
      if (status['grpc-status'] === '0') resolve(readStrings(Buffer.concat(chunks).subarray(5)));
      else reject(new Error(decodeURIComponent(String(status['grpc-message'] ?? 'request failed'))));
    });
    const text = Buffer.from(nonce);
    stream.end(Buffer.concat([Buffer.from([0, 0, 0, 0, text.length + 2, 10, text.length]), text]));
  });
}

/** Reads the strings of a protobuf message that has only short string fields. */
function readStrings(message: Buffer): Map<number, string> {
  const fields = new Map<number, string>();
  for (let offset = 0; offset < message.length; ) {
    const field = (message[offset++] ?? 0) >> 3;
    let length = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const byte = message[offset++] ?? 0;
      length |= (byte & 127) << shift;
      if (byte < 128) break;
    }
    fields.set(field, message.toString('utf8', offset, offset + length));
    offset += length;
  }
  return fields;
}
